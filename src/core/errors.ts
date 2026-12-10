export type BridgeErrorCode =
  | "AUTHENTICATION_REQUIRED"
  | "AUTHENTICATION_FAILED"
  | "PATH_OUTSIDE_WORKSPACE"
  | "SYMLINK_ESCAPE"
  | "SENSITIVE_ACCESS_DENIED"
  | "USER_PERMISSION_DENIED"
  | "FILE_NOT_FOUND"
  | "FILE_ALREADY_EXISTS"
  | "DIRECTORY_ALREADY_EXISTS"
  | "FILE_IS_DIRECTORY"
  | "PATH_IS_FILE"
  | "FILE_CHANGED_DURING_APPROVAL"
  | "FILE_CONFLICT"
  | "FILE_TOO_LARGE"
  | "BINARY_FILE"
  | "PROTECTED_PATH"
  | "OPERATION_NOT_SUPPORTED"
  | "COMMAND_BLOCKED"
  | "INVALID_ARGUMENT"
  | "PROCESS_NOT_FOUND";

export class BridgeError extends Error {
  constructor(
    public readonly code: BridgeErrorCode,
    message: string
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

export function toolErrorFromBridge(err: BridgeError) {
  return {
    content: [{ type: "text" as const, text: `[${err.code}] ${err.message}` }],
    isError: true as const,
  };
}

export function toolErrorMessage(err: unknown): string {
  if (err instanceof BridgeError) {
    return `[${err.code}] ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return "Unknown error";
}
