"""EmbedScope stdio MCP。独立标准库入口，只转发结构化操作。"""
import json
import os
from pathlib import Path
import socket
import sys

HOME = Path(os.environ.get('EMBEDSCOPE_HOME',Path(os.environ['LOCALAPPDATA'])/'EmbedScope'))
ITEM = dict(type='object',properties={
    'name':dict(type='string',description='寄存器、字段、符号或 name@0x地址，与 address 二选一'),
    'address':dict(type=['integer','string']), 'width':dict(enum=[8,16,32]),
    'value':dict(type=['string','integer']), 'type':dict(enum=['int','uint','float']),
    'alias':dict(type='string'),'unit':dict(type='string'),'scale':dict(type='number'),'offset':dict(type='number')},
    additionalProperties=False)
PARAMS = dict(ITEM['properties'], **{k:dict(type='string') for k in
    'session probe target reason request q task source level status kind op first second id client'.split()},
    **{k:dict(type='integer') for k in 'offset limit count channel before after low high clip speed_khz'.split()},
    **{k:dict(type='number') for k in 'period_ms duration_s start end'.split()},
    samples=dict(type='boolean'),only=dict(type='boolean'),protocol=dict(enum=['swd','jtag']),
    action=dict(enum=['halt','resume','reset']),note=dict(type='string'),
    channels=dict(type='array',items=ITEM,maxItems=64),items=dict(type='array',items=ITEM,maxItems=4096),
    values=dict(type='array',items=dict(type=['integer','string'])),
    trigger=dict(type='object',properties=dict(channel=dict(type='integer'),op=dict(enum=['above','below','change']),
        threshold=dict(type='number'),basis=dict(enum=['raw','value']),pre_s=dict(type='number'),
        post_s=dict(type='number'),stop=dict(type='boolean')),required=['channel','op'],additionalProperties=False))
TOOLS = []


def _tool(name, desc, required='', optional=''):
    keys = (required+' '+optional).split()
    TOOLS.append(dict(name=name,description=desc,inputSchema=dict(type='object',
        properties={k:PARAMS[k] for k in keys},required=required.split(),additionalProperties=False)))


_tool('device_list','枚举物理探针与独立的模拟设备')
_tool('device_status','查询当前 session、CPU、映射和权限，硬件请求前先调用')
_tool('device_connect','请求本机批准连接，速率为 kHz','probe protocol speed_khz','target reason')
_tool('device_disconnect','请求本机批准断开','session','reason')
_tool('cpu_control','请求暂停、恢复或复位，需本机批准','session action','reason')
_tool('request_status','只查询审批状态，不重放操作','request')
for kind in ('register','symbol'):
    _tool(kind+'_search','搜索路径或地址，重名使用 path','','q offset limit')
for kind in ('register','variable'):
    _tool(kind+'_read','即时读取字段、寄存器或静态变量','session name','reason')
_tool('register_write','提交原始整数或位域值，pending 时等待用户操作','session name value','reason')
_tool('memory_read','即时读，count 为访问单元数，位宽默认 32','session address','width count reason')
_tool('memory_write','提交原始整数数组','session address values','width reason')
_tool('batch_read','按序读，危险项跳过','session items')
_tool('batch_write','先检查全部目标，提交审批，无回滚','session items','reason')
_tool('monitor_start','周期 ms，时长秒，通道和触发下标从 0 开始','session channels period_ms','duration_s trigger')
_tool('monitor_list','本次启动的任务，按新到旧','','offset limit')
_tool('monitor_stop','停止指定任务，不影响 CPU','task')
_tool('monitor_data','查缓存，默认统计。samples 取原始样本，时间为 Unix 秒','task','channel samples start end clip offset limit')
_tool('log_query','倒序，kind=system/io，时间为 Unix 秒，下一页传 before','','kind q session task source level status op request client start end low high before after limit')
_tool('snapshot_create','即时采集安全项，跳过有副作用项','session items','note')
_tool('snapshot_list','离线快照，提供 id 查询明细','','id offset limit')
_tool('snapshot_diff','离线按地址位宽对比','first second','only offset limit')


class Bridge:
    def __init__(self):
        self.sock = self.stream = None

    def close(self):
        if self.stream:
            self.stream.close()
        if self.sock:
            self.sock.close()
        self.sock = self.stream = None

    def call(self, op, params):
        try:
            if self.sock is None:
                info = json.loads((HOME/'endpoint.json').read_text(encoding='utf8'))
                self.sock = socket.create_connection(('127.0.0.1',info['port']), 3)
                self.stream = self.sock.makefile('rb')
                self.sock.sendall(info['token'].encode()+b'\n')
                if self.stream.readline(10)!=b'ok\n':
                    raise ConnectionError('GUI 身份校验失败')
                self.sock.settimeout(60)
            data = json.dumps(dict(op=op,params=params)).encode()+b'\n'
            if len(data)>1048576:
                return dict(status='invalid',error='请求超过 1 MiB')
            self.sock.sendall(data)
            return json.loads(self.stream.readline())
        except (OSError,ValueError,KeyError) as exc:
            connected = self.stream is not None
            self.close()
            return dict(status='unknown' if connected else 'unavailable',
                        error=f'请检查 EmbedScope GUI。通信失败，不自动重发: {exc}')

    def process(self, req):
        method, p = req['method'],req.get('params',{})
        if method=='initialize':
            v = p.get('protocolVersion')
            return dict(protocolVersion=v if v in ('2024-11-05','2025-03-26','2025-06-18','2025-11-25') else '2025-11-25',
                        capabilities={'tools':{'listChanged':False}},serverInfo=dict(name='EmbedScope',version='1.0.0'))
        if method=='ping':
            return {}
        if method=='tools/list':
            return {'tools':TOOLS}
        if method!='tools/call':
            raise KeyError(method)
        name, args = p['name'],p.get('arguments',{})
        schema = next((t['inputSchema'] for t in TOOLS if t['name']==name),None)
        if not schema or not isinstance(args,dict) or set(args)-set(schema['properties']) or set(schema['required'])-set(args):
            raise ValueError('工具名或参数无效')
        result = self.call(name,args)
        return dict(content=[dict(type='text',text=json.dumps(result,ensure_ascii=False))],structuredContent=result,
                    isError=result.get('status') not in ('ok','pending','partial'))


def run():
    """按行收发 JSON-RPC，stdout 不写调试消息。"""
    bridge = Bridge()
    try:
        for line in sys.stdin.buffer:
            reply = dict(jsonrpc='2.0',id=None)
            try:
                req = json.loads(line)
                if 'id' not in req:
                    continue
                reply['id'] = req['id']
                reply['result'] = bridge.process(req)
            except (ValueError,TypeError,KeyError) as exc:
                reply['error'] = dict(code=-32601 if isinstance(exc,KeyError) else -32602,message=str(exc))
            sys.stdout.buffer.write(json.dumps(reply,ensure_ascii=False).encode()+b'\n')
            sys.stdout.buffer.flush()
    finally:
        bridge.close()


if __name__=='__main__':
    run()
