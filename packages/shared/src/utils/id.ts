import { nanoid } from "nanoid";

const PREFIXES = {
  org: "org_",
  conv: "conv_",
  msg: "msg_",
  key: "key_",
  chk: "chk_",
  seat: "seat_",
  whk: "whk_",
  whd: "whd_",
  usg: "usg_",
  aud: "aud_",
  vlt: "vlt_",
  stv: "stv_",
  clm: "clm_", // org claim link (migration 0040)
  rev: "rev_", // superseded message body (migration 0041)
  rk: "rk_", // held-back reindex (migration 0053)
  att: "att_", // kept image or file (migration 0057)
} as const;

type PrefixKey = keyof typeof PREFIXES;

export function generateId(prefix: PrefixKey, size = 21): string {
  return `${PREFIXES[prefix]}${nanoid(size)}`;
}

export function generateApiKeyRaw(): { raw: string; prefix: string } {
  const raw = `engram_sk_live_${nanoid(32)}`;
  const prefix = raw.slice(0, 20);
  return { raw, prefix };
}

export function generateWebhookSecret(): string {
  return `whsec_${nanoid(32)}`;
}
