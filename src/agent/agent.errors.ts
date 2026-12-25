import { ApiError } from "../lib/api-error.js";

/** An ApiError with a stable machine-readable code, which an agent can branch on. */
export class AgentError extends ApiError {
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(status, message);
    this.name = "AgentError";
    this.code = code;
  }
}
