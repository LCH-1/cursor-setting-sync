import { normalizeWorkspaceUri, type WorkspaceIdentity } from "./workspace";

const SSH_AUTHORITY_PREFIX = "ssh-remote+";
const MAX_URI_LENGTH = 16_384;
const MAX_CANDIDATES = 128;
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/u;

export interface SshWorkspaceMappingCandidate {
  sourceWorkspaceId: string;
  sourceWorkspaceUri: string;
  targetWorkspaceId: string;
  targetWorkspaceUri: string;
  reason: "same-uri" | "same-path";
  remotePath: string;
  sourceAuthority: string;
  targetAuthority: string;
}

export function getSshWorkspaceFolderIdentity(uri: string): { authority: string; path: string } | null {
  if (uri.length > MAX_URI_LENGTH || CONTROL_CHARACTERS.test(uri) || !isUtf8(uri) ||
      uri.slice(0, 16).toLowerCase() !== "vscode-remote://") return null;
  const raw = /^vscode-remote:\/\/([^/?#]+)(\/[^?#]*)$/iu.exec(uri);
  if (raw === null) return null;
  let authority: string;
  let path: string;
  try {
    authority = decodeURIComponent(raw[1]!);
    path = decodeURIComponent(raw[2]!);
  } catch { return null; }
  if (!authority.startsWith(SSH_AUTHORITY_PREFIX) ||
      !/^[A-Za-z0-9._-]+$/u.test(authority.slice(SSH_AUTHORITY_PREFIX.length)) ||
      CONTROL_CHARACTERS.test(path) || !isUtf8(path) || /[\\?#]/u.test(path) ||
      path.split("/").some(segment => segment === "." || segment === "..")) return null;
  const normalized = normalizeWorkspaceUri(`vscode-remote://${raw[1]!}${raw[2]!}`, "linux");
  const identity = /^vscode-remote:\/\/(ssh-remote\+[A-Za-z0-9._-]+)(\/.*)?$/u.exec(normalized);
  if (identity === null) return null;
  return { authority: identity[1]!, path: identity[2] ?? "/" };
}

export function findSshWorkspaceMappingCandidates(
  source: { sourceWorkspaceId: string; sourceWorkspaceUri: string },
  targets: readonly WorkspaceIdentity[],
  options: { maxCandidates?: number } = {},
): { candidates: SshWorkspaceMappingCandidate[]; truncated: boolean } {
  const limit = options.maxCandidates ?? MAX_CANDIDATES;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CANDIDATES) {
    throw new Error("The SSH workspace candidate limit must be between 1 and 128.");
  }
  const sourceIdentity = getSshWorkspaceFolderIdentity(source.sourceWorkspaceUri);
  if (sourceIdentity === null) return { candidates: [], truncated: false };
  const candidates: SshWorkspaceMappingCandidate[] = [];
  let truncated = false;
  for (const target of targets) {
    const identity = getSshWorkspaceFolderIdentity(target.uri);
    if (identity === null || identity.path !== sourceIdentity.path) continue;
    const sameAuthority = identity.authority === sourceIdentity.authority;
    if (!sameAuthority && (!isPlainAuthority(identity.authority) || !isPlainAuthority(sourceIdentity.authority))) continue;
    // Different aliases only create review choices; no server equivalence is inferred.
    const candidate: SshWorkspaceMappingCandidate = {
      sourceWorkspaceId: source.sourceWorkspaceId,
      sourceWorkspaceUri: source.sourceWorkspaceUri,
      targetWorkspaceId: target.id,
      targetWorkspaceUri: target.uri,
      reason: sameAuthority ? "same-uri" : "same-path",
      remotePath: sourceIdentity.path,
      sourceAuthority: sourceIdentity.authority,
      targetAuthority: identity.authority,
    };
    const duplicate = candidates.findIndex(existing => existing.targetWorkspaceId === target.id &&
      existing.targetAuthority === identity.authority);
    if (duplicate >= 0) {
      if (compareText(candidates[duplicate]!.targetWorkspaceUri, target.uri) <= 0) continue;
      candidates.splice(duplicate, 1);
    }
    let low = 0;
    let high = candidates.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (compareCandidates(candidates[middle]!, candidate) <= 0) low = middle + 1;
      else high = middle;
    }
    candidates.splice(low, 0, candidate);
    if (candidates.length > limit) {
      candidates.pop();
      truncated = true;
    }
  }
  return { candidates, truncated };
}

function isPlainAuthority(authority: string): boolean {
  const alias = authority.slice(SSH_AUTHORITY_PREFIX.length);
  if (alias.length > 255) return false;
  if (alias.length % 2 === 0 && /^[a-f0-9]+$/iu.test(alias)) {
    return !Buffer.from(alias, "hex").toString("utf8").trimStart().startsWith("{");
  }
  return true;
}

function isUtf8(value: string): boolean {
  return Buffer.from(value, "utf8").toString("utf8") === value;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareCandidates(left: SshWorkspaceMappingCandidate, right: SshWorkspaceMappingCandidate): number {
  return Number(left.reason === "same-path") - Number(right.reason === "same-path") ||
    compareText(left.targetAuthority, right.targetAuthority) ||
    compareText(left.targetWorkspaceId, right.targetWorkspaceId) ||
    compareText(left.targetWorkspaceUri, right.targetWorkspaceUri);
}
