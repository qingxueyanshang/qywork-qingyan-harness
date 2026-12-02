"""以 qywork.io 的身份经 HTTPS 提供站点目录中的文件，供 macOS 应用内更新的检查使用（`.github/workflows/macos-update-check.yml`）。

在 443 端口同时监听 IPv4 与 IPv6：/etc/hosts 中 qywork.io 的两种地址都指向本机，客户端先连接哪一种由系统决定。
每个请求写入日志一行（请求行与状态码），检查步骤按日志判断应用是否已取得更新清单与更新包。

用法：sudo python3 serve.py <证书链> <私钥> <站点目录> <日志>
"""

import functools
import http.server
import socket
import ssl
import sys

cert, key, root, log = sys.argv[1:5]


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        with open(log, 'a', encoding='utf-8') as f:
            f.write('%s %s\n' % (self.log_date_time_string(), format % args))


class Server(http.server.ThreadingHTTPServer):
    address_family = socket.AF_INET6

    def server_bind(self):
        # 不设置时 IPv6 套接字只接受 IPv6 连接，经 127.0.0.1 的连接被拒绝。
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(cert, key)
server = Server(('::', 443), functools.partial(Handler, directory=root))
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
