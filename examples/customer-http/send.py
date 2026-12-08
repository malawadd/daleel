#!/usr/bin/env python3
"""Send one job through the buyer's private Daleel HTTP sidecar."""

import argparse
import json
import os
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def dispatch(url, token, request_id, route, action, job):
    parsed = urlsplit(url)
    if parsed.path != "/v1/dispatch" or parsed.query or parsed.fragment:
        raise ValueError("Use the sidecar's exact /v1/dispatch URL.")
    if parsed.username or parsed.password or not parsed.hostname:
        raise ValueError("Use a sidecar URL with a hostname and no embedded credentials.")
    if parsed.scheme != "https" and (
        parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "::1"}
    ):
        raise ValueError("Use HTTPS or a literal loopback address for local HTTP.")

    payload = json.dumps(
        {"routeId": route, "action": action, "requestId": request_id, "job": job},
        allow_nan=False,
    ).encode("utf-8")
    request = Request(
        url,
        data=payload,
        method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    with build_opener(RejectRedirect()).open(request, timeout=20) as response:
        body = response.read(16_385)
    if len(body) > 16_384:
        raise ValueError("Daleel response exceeded the size limit.")
    result = json.loads(body)
    if not isinstance(result, dict) or result.get("status") not in {
        "delivered", "held", "denied", "uncertain"
    }:
        raise ValueError("Daleel returned an unexpected result.")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("request_id", help="Stable ID for this logical job")
    parser.add_argument("--fixture", action="store_true", help="Use the loopback Daleel demo buyer")
    parser.add_argument("--url", default=os.environ.get("DALEEL_BUYER_URL", "http://127.0.0.1:7357/v1/dispatch"))
    parser.add_argument("--route", default="support-triage")
    parser.add_argument("--action", default="classify-ticket")
    parser.add_argument("--job", help="JSON file to send instead of the fictional ticket")
    args = parser.parse_args()
    url = "http://127.0.0.1:7357/v1/dispatch" if args.fixture else args.url
    token = "daleel-fixture-local-buyer" if args.fixture else os.environ.get("DALEEL_BUYER_TOKEN")
    if not token:
        parser.error("set DALEEL_BUYER_TOKEN or use --fixture for the bundled demo")

    try:
        if args.job:
            with open(args.job, encoding="utf-8") as job_file:
                job = json.load(job_file)
        else:
            job = {"subject": "Fictional return request", "queue": "shipping"}
        result = dispatch(url, token, args.request_id, args.route, args.action, job)
    except HTTPError as error:
        print(f"Daleel buyer returned HTTP {error.code}.", file=sys.stderr)
        return 1
    except (URLError, TimeoutError):
        print("Daleel buyer is unavailable.", file=sys.stderr)
        return 1
    except (ValueError, OSError):
        print("Check the buyer URL and the supplied job JSON.", file=sys.stderr)
        return 1

    print(json.dumps(result))
    return 0 if result["status"] == "delivered" else 2


if __name__ == "__main__":
    sys.exit(main())
