import { hostname } from 'node:os';

/**
 * Identifies the running process for operational checks.
 *
 * Docker sets the container hostname to the container ID by default, and
 * Compose gives each replica of a service a distinct container ID, so this
 * value differs between replicas and is stable for the lifetime of one
 * process. When the application runs outside a container it falls back to the
 * machine hostname, which is enough for local runs.
 *
 * The value is exposed as the `X-Instance-Id` response header so that a caller
 * behind the reverse proxy can tell which replica served a request.
 */
export const INSTANCE_ID: string = hostname();
