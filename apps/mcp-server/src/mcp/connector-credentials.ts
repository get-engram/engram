import { containsCredential } from "@getengram/shared";

// Inspect the strings as supplied, including nested metadata keys. Scanning
// serialized JSON instead can hide a token behind an escaped newline.
export function hasCredentialInNote(input: unknown): boolean {
  const pending = [input];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      if (containsCredential(value)) return true;
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (containsCredential(key)) return true;
        pending.push(item);
      }
    }
  }
  return false;
}

export function credentialError() {
  return {
    isError: true as const,
    content: [{
      type: "text" as const,
      text: JSON.stringify({
        error: "credential_detected",
        message: "Nothing was saved. This looks like a credential. Only a non-sensitive name belongs in a memory note. Engram Vault is separate and available through the local CLI.",
      }),
    }],
  };
}
