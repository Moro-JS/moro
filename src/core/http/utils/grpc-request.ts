import type { IncomingHttpHeaders } from 'http2';

/**
 * Whether an HTTP/2 request is a gRPC call: a POST with gRPC's content type,
 * alone, with a codec behind it (`application/grpc+proto`) or with parameters.
 * `application/grpc-web` is another protocol, and a request like any other.
 */
export function isGrpcRequest(headers: IncomingHttpHeaders): boolean {
  return (
    headers[':method'] === 'POST' &&
    /^application\/grpc(?:[+;]|$)/i.test(headers['content-type'] ?? '')
  );
}
