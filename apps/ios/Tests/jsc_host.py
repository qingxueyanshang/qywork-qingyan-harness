"""在 Linux 的 JavaScriptCore 上执行应用资源与原生存储。只替代 Swift 消息收发和模型网络响应。"""
import ctypes as c
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import uuid


lib = c.CDLL(sys.argv[1])
ptr, string, size = c.c_void_p, c.c_char_p, c.c_size_t
pointer = c.POINTER(ptr)
callback = c.CFUNCTYPE(ptr, ptr, ptr, ptr, size, pointer, pointer)


def load(name, result, *args):
    fn = getattr(lib, name)
    fn.restype, fn.argtypes = result, args
    return fn


create = load('JSGlobalContextCreate', ptr, ptr)
release = load('JSGlobalContextRelease', None, ptr)
global_object = load('JSContextGetGlobalObject', ptr, ptr)
function = load('JSObjectMakeFunctionWithCallback', ptr, ptr, ptr, callback)
set_property = load('JSObjectSetProperty', None, ptr, ptr, ptr, ptr, c.c_uint, ptr)
jsstr = load('JSStringCreateWithUTF8CString', ptr, string)
free_str = load('JSStringRelease', None, ptr)
value = load('JSValueMakeString', ptr, ptr, ptr)
text = load('JSValueToStringCopy', ptr, ptr, ptr, ptr)
utf16_length = load('JSStringGetLength', size, ptr)
utf8 = load('JSStringGetUTF8CString', size, ptr, ptr, size)
evaluate = load('JSEvaluateScript', ptr, ptr, ptr, ptr, ptr, c.c_int, pointer)
install = load('QYInstallStorage', c.c_int, ptr, string)
close = load('QYCloseStorage', None, ptr)
read = load('QYReadFile', c.c_int, c.c_int, string, pointer, c.POINTER(size), ptr, ptr)
write = load('QYWriteFile', c.c_int, c.c_int, string, string, size, string, ptr, ptr)
free = load('free', None, ptr)


def decode(ctx, item):
    key = text(ctx, item, None)
    buf = c.create_string_buffer(3 * utf16_length(key) + 1)
    utf8(key, buf, len(buf))
    free_str(key)
    return buf.value.decode('utf-8')


def js(ctx, source):
    raw = jsstr(source.encode())
    error = ptr()
    evaluate(ctx, raw, None, None, 1, c.byref(error))
    free_str(raw)
    if error.value:
        raise RuntimeError(decode(ctx, error.value))


def encoded(obj):
    return json.dumps(obj, separators=(',', ':'))


class Host:
    def __init__(self, base):
        self.base = base
        self.model = 'example-text'
        self.marker = uuid.uuid4().hex
        self.queue = []
        self.events = []
        self.results = {}
        self.hashes = {}
        self.attempts = []
        self.failure = None
        self.hold = False
        self.roots = {}
        self.callback = callback(self.bridge)

    def bridge(self, ctx, _fn, _self, _n, args, _exception):
        try:
            response = {'value': self.invoke(json.loads(decode(ctx, args[0])))}
        except Exception as error:
            self.failure = error
            response = {'failure': {'code': 'test', 'message': str(error)}}
        raw = jsstr(encoded(response).encode())
        answer = value(ctx, raw)
        free_str(raw)
        return answer

    def open(self):
        self.ctx = ctx = create(None)
        assert install(ctx, os.fsencode(self.base)) == 0
        key = jsstr(b'__qyNative')
        set_property(ctx, global_object(ctx), key, function(ctx, None, self.callback), 0, None)
        free_str(key)
        js(ctx, Path(sys.argv[2]).read_text(encoding='utf8'))
        config = encoded({'id': self.model, 'protocol': 'openai_chat_completions'})
        js(ctx, f'globalThis.dispatch=qyLocal.open({encoded(config)})')

    def end(self):
        self.command(None)
        close(self.ctx)
        release(self.ctx)

    def pump(self):
        while self.queue:
            ticket, answer = self.queue.pop(0)
            js(self.ctx, f'qyLocal.deliver({ticket},{encoded(encoded(answer))})')
        if self.failure:
            raise self.failure

    def command(self, cmd, ticket=1, wait=True):
        self.results.pop(ticket, None)
        request = encoded(cmd) if cmd else ''
        js(self.ctx, f'dispatch({ticket},{encoded(request)})')
        self.pump()
        if wait:
            assert ticket in self.results, ('未收到终态', self.events[-1:])
            result = self.results[ticket]
            assert 'failure' not in result, result
            return result['value']

    def respond(self, r):
        index = len(self.attempts)
        assert r['headers']['x-qywork-attempt'] not in self.attempts
        self.attempts.append(r['headers']['x-qywork-attempt'])
        if self.hold:
            return
        last = json.loads(r['body'])['messages'][-1]
        if index == 0:
            assert self.marker not in r['body']
            name, args = 'read_file', {'path': '清单.txt'}
        elif index == 1:
            assert last['tool_call_id'] == 'call_0' and self.marker in last['content'], last
            name, args = 'write_file', {'mode': 'create', 'path': '核对单.txt', 'content': self.marker}
        else:
            assert index == 2 and last['tool_call_id'] == 'call_1' and '核对单.txt' in last['content'], last
        if index < 2:
            delta = {'tool_calls': [{'index': 0, 'id': f'call_{index}', 'type': 'function',
                                     'function': {'name': name, 'arguments': encoded(args)}}]}
        else:
            delta = {'content': '完成'}
        payload = {'choices': [{'index': 0, 'delta': delta, 'finish_reason': 'tool_calls' if index < 2 else 'stop'}],
                   'usage': {'prompt_tokens': 1000, 'completion_tokens': 10, 'total_tokens': 1010}}
        body = ('data: ' + json.dumps(payload, ensure_ascii=False) + '\r\n\r\ndata: [DONE]\n\n').encode()
        self.queue.append((r['id'], {'value': {'status': 200, 'headers': {'x-qywork-request-id': f'rq_ios{index}'}}}))
        for pos in range(0, len(body), 7):
            self.queue.append((r['id'], {'value': {'bytes': list(body[pos:pos + 7])}}))
        self.queue.append((r['id'], {'done': True}))

    def file(self, r):
        path = self.roots[r['root']]
        name = r['path'].encode()
        if r['op'] == 'list':
            return [{'name': item.name, 'kind': 'file'} for item in path.iterdir()]
        fd = os.open(path, os.O_DIRECTORY)
        try:
            if r['op'] == 'read':
                data, length = ptr(), size()
                assert read(fd, name, c.byref(data), c.byref(length), None, None) == 0
                raw = c.string_at(data, length.value)
                free(data)
                return {'text': raw.decode(), 'version': hashlib.sha256(raw).hexdigest()}
            raw = r['text'].encode()
            version = r['expected']
            assert write(fd, name, raw, len(raw), version.encode() if version else None, None, None) == 0
            return {'path': r['path'], 'version': hashlib.sha256(raw).hexdigest()}
        finally:
            os.close(fd)

    def invoke(self, r):
        op = r['op']
        if op == 'uuid': return str(uuid.uuid4())
        if op == 'random': return list(os.urandom(r['count']))
        if op == 'decode': return bytes(r['bytes']).decode('utf8', 'strict' if r['fatal'] else 'replace')
        if op == 'sha256': return hashlib.sha256(r['input'].encode()).hexdigest()
        if op == 'hash.start':
            key = max(self.hashes, default=0) + 1
            self.hashes[key] = hashlib.sha256()
            return key
        if op == 'hash.update': return self.hashes[r['id']].update(bytes(r['bytes']))
        if op == 'hash.end': return self.hashes.pop(r['id']).hexdigest()
        if op == 'createRoot':
            ident = str(uuid.uuid4())
            root = '/projects/' + ident
            self.roots[root] = self.base / ident
            self.roots[root].mkdir()
            return root
        if op == 'removeEmptyRoot': return self.roots[r['root']].rmdir()
        if op in ('read', 'write', 'list'):
            self.queue.append((r['id'], {'value': self.file(r), 'done': True}))
        elif op == 'result': self.results[r['id']] = r
        elif op == 'event':
            event = r['event']
            kind = event['type']
            if kind in ('run.started', 'run.finished', 'tool.started', 'tool.finished'):
                with sqlite3.connect(self.base / 'qywork.sqlite3') as db:
                    table, field = ('runs', 'runId') if kind.startswith('run.') else ('steps', 'stepId')
                    saved = db.execute(f'SELECT status FROM {table} WHERE id = ?', [event[field]]).fetchone()
                    assert saved == (event.get('status', 'running'),), (kind, saved)
            self.events.append(event)
        elif op == 'stream': self.respond(r)
        elif op == 'cancel': self.queue = [pair for pair in self.queue if pair[0] != r['id']]
        elif op not in ('timer', 'log'): raise ValueError(op)

    def run(self):
        self.open()
        cmd = {'type': 'workspace.create', 'name': '项目', 'model': self.model}
        first = self.command(cmd)
        a, b = self.roots[first['rootPath']], self.roots[self.command(cmd)['rootPath']]
        (a / '清单.txt').write_text(self.marker)
        (b / '清单.txt').write_text('不同内容')
        identity = {'clientRequestId': str(uuid.uuid4()), 'conversationId': first['conversationId']}
        send = dict(identity, type='message.send', content='根据清单生成核对单，保留原件。')
        result = self.command(send)
        assert result['status'] == 'done' and result['stopReason'] == 'completed', result
        assert len([e for e in self.events if e['type'] == 'tool.finished']) == 2
        self.end()
        self.open()
        assert result == self.command(dict(identity, type='run.lookup')) == self.command(send)
        assert len(self.attempts) == 3
        assert (a / '核对单.txt').read_text() == self.marker == (a / '清单.txt').read_text()
        assert (b / '清单.txt').read_text() == '不同内容' and not (b / '核对单.txt').exists()
        self.hold = True
        self.command(dict(send, clientRequestId=str(uuid.uuid4())), ticket=2, wait=False)
        assert len(self.attempts) == 4 and 2 not in self.results
        assert self.command({'type': 'conversation.interrupt', 'conversationId': first['conversationId']})['interrupted']
        assert self.results[2]['value']['status'] == 'interrupted', self.results[2]
        orphan = dict(send, clientRequestId=str(uuid.uuid4()))
        self.command(orphan, ticket=3, wait=False)
        assert len(self.attempts) == 5 and 3 not in self.results
        # 在收到任何响应前销毁上下文，未执行应用的正常收尾。
        close(self.ctx)
        release(self.ctx)
        self.open()
        interrupted = self.command(dict(orphan, type='run.lookup'))
        assert interrupted['status'] == 'interrupted' and interrupted['stopReason'] == 'process_exit', interrupted
        assert self.command(orphan) == interrupted and len(self.attempts) == 5
        self.end()
        with sqlite3.connect(self.base / 'qywork.sqlite3') as conn:
            assert conn.execute('SELECT status FROM provider_requests WHERE run_id=?', [interrupted['runId']]).fetchall() == [('uncertain',)]
            assert conn.execute('PRAGMA integrity_check').fetchone() == ('ok',)
            assert conn.execute('PRAGMA foreign_key_check').fetchall() == []
            assert conn.execute('SELECT count(*) FROM provider_requests WHERE status="received"').fetchone() == (3,)
            print('PASS:', result, 'runs:', conn.execute('SELECT status,stop_reason FROM runs').fetchall())


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(dir=Path(sys.argv[1]).resolve().parent) as where:
        Host(Path(where)).run()
