// gRPC Adapters Export
// Central export point for all gRPC adapter implementations

export { GrpcJsAdapter } from './grpc-js-adapter.js';

// (EngineGrpcAdapter is loaded by GrpcManager when it is asked for: it serves an
// application, and is of no use without one.)

// Additional adapters can be added here
// export { GrpcWebAdapter } from './grpc-web-adapter.js';
