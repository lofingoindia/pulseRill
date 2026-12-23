"""Exports one trace with the OpenTelemetry Python SDK's OTLP/HTTP exporter,
protobuf or JSON as the first argument says, configured only by the standard
OTEL_* environment variables (endpoint, headers, compression, resource), and
prints the trace and span ids and the export results as JSON. With "chain URL"
it exports protobuf and the trace is one server span that calls URL, passing on
its trace context. Run by scripts/qualify-otlp-interop.mjs with python -I.

Requires opentelemetry-sdk, opentelemetry-exporter-otlp-proto-http and
opentelemetry-exporter-otlp-json-http.
"""

import json
import sys
import urllib.request
from importlib.metadata import version

from opentelemetry import propagate, trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SpanExporter

chain = sys.argv[2] if len(sys.argv) == 3 and sys.argv[1] == "chain" else None
if chain or sys.argv[1:] == ["protobuf"]:
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

    package = "opentelemetry-exporter-otlp-proto-http"
elif sys.argv[1:] == ["json"]:
    from opentelemetry.exporter.otlp.json.http.trace_exporter import OTLPSpanExporter

    package = "opentelemetry-exporter-otlp-json-http"
else:
    raise SystemExit("usage: otlp-interop.py protobuf | json | chain URL")

results = []


class Recorded(SpanExporter):
    """The SDK's exporter, with each export result kept."""

    def __init__(self):
        self.exporter = OTLPSpanExporter()

    def export(self, spans):
        result = self.exporter.export(spans)
        results.append(result.name)
        return result

    def shutdown(self):
        self.exporter.shutdown()


def span_id(span):
    return format(span.get_span_context().span_id, "016x")


provider = TracerProvider(resource=Resource.create())
provider.add_span_processor(BatchSpanProcessor(Recorded()))
tracer = provider.get_tracer("interop-python", "1.0.0")
with tracer.start_as_current_span(
    "GET /checkout",
    kind=trace.SpanKind.SERVER,
    attributes={"http.route": "/checkout", "http.request.method": "GET"},
) as root:
    spans = {"root": span_id(root)}
    if chain:
        with tracer.start_as_current_span(
            "GET", kind=trace.SpanKind.CLIENT, attributes={"http.request.method": "GET"}
        ):
            headers = {}
            propagate.inject(headers)
            urllib.request.urlopen(urllib.request.Request(chain, headers=headers), timeout=10).read()
    else:
        with tracer.start_as_current_span(
            "POST",
            kind=trace.SpanKind.CLIENT,
            attributes={
                "http.request.method": "POST",
                "server.address": "payments.example",
                "url.full": "https://payments.example/charge?access_token=interop-secret",
            },
        ) as client:
            client.add_event("retry", {"attempt": 2})
            with tracer.start_as_current_span(
                "SELECT orders",
                kind=trace.SpanKind.CLIENT,
                attributes={"db.system": "postgres", "db.operation.name": "SELECT"},
            ) as database:
                database.record_exception(ValueError("connection reset"))
                database.set_status(trace.Status(trace.StatusCode.ERROR, "connection reset"))
        spans |= {"client": span_id(client), "database": span_id(database)}
provider.force_flush()
provider.shutdown()
print(
    json.dumps(
        {
            "traceId": format(root.get_span_context().trace_id, "032x"),
            "spans": spans,
            "results": results,
            "sdk": version("opentelemetry-sdk"),
            "exporter": f"{package} {version(package)}",
        }
    )
)
