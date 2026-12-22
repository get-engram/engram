"""Check the public edge with stock Python 3.9+ (issue #543). No API key needed."""

import json
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ORIGIN = "https://mcp.getengram.app"


def check(request, expected_status):
    # Leave User-Agent unset. urllib's default is what triggered Cloudflare 1010.
    try:
        response = urlopen(request, timeout=15)
    except HTTPError as error:
        response = error  # A 401 is expected for the unauthenticated MCP probe.

    with response:
        if response.status == 403 and b"1010" in response.read(4096):
            raise ValueError("Cloudflare 1010 before authentication")
        if response.geturl() != request.full_url:
            raise ValueError("unexpected redirect")
        if response.status != expected_status:
            raise ValueError(f"expected HTTP {expected_status}, got {response.status}")
        if response.headers.get_content_type() != "application/json":
            raise ValueError("expected a JSON response")
        body = json.load(response)
        if not isinstance(body, dict):
            raise ValueError("expected a JSON object")
        if expected_status == 200:
            if body.get("status") != "ok" or body.get("service") != "engram-mcp-server":
                raise ValueError("unexpected health response")
        else:
            challenge = f'Bearer resource_metadata="{ORIGIN}/.well-known/oauth-protected-resource"'
            if response.headers.get("WWW-Authenticate") != challenge or not body.get("error"):
                raise ValueError("missing Engram authentication challenge")


def main():
    initialize = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "engram-check", "version": "1.0"},
        },
    }
    health = Request(ORIGIN + "/health")
    mcp = Request(
        ORIGIN + "/mcp",
        data=json.dumps(initialize).encode(),
        headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
    )
    failed = False
    for request, status in [(health, 200), (mcp, 401)]:
        label = f"{request.get_method()} {request.selector}"
        try:
            check(request, status)
            print(f"{label} OK (HTTP {status})")
        except (OSError, ValueError) as error:
            print(f"{label} failed ({error})")
            failed = True
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
