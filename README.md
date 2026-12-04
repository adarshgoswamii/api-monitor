# API Monitor

A small application for tracking HTTP endpoint availability and latency.

## Scope
Record timestamped checks, response codes, latency and failure reasons. Provide a clear status history and distinguish observed availability from an SLA.

## Engineering requirements
- Timeouts and bounded request frequency
- Safe URL validation and server-side request forgery protections for any hosted checker
- Deterministic tests using mocked HTTP responses
- Documented deployment and measurement limitations

This repository is initialized for development.
