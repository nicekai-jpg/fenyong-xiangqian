#!/usr/bin/env python3
# 开发用静态服务器：强制 no-store，避免改完 js 刷新还是旧代码。
# 用法：python3 scripts/serve.py [port]，默认 8123
import http.server
import os
import socket
import socketserver
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8123
HOST = sys.argv[2] if len(sys.argv) > 2 else '127.0.0.1'
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        super().end_headers()

    def log_message(self, fmt, *args):
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
    # 浏览器一次会并发拉十几个 ES module，默认 backlog=5 容易丢连接（表现为
    # "Failed to fetch dynamically imported module"），这里放大队列。
    request_queue_size = 256


with Server((HOST, PORT), Handler) as httpd:
    print(f'serving {ROOT} at http://127.0.0.1:{PORT}/ (no-store, backlog=256)')
    httpd.serve_forever()
