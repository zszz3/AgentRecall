import { z } from "zod";
import { SKILL_INSTALL_TARGETS, type SkillInstallTarget } from "../../core/agent-skill-registry";
import { defineIpcRequest } from "./contract";

const noInput = z.tuple([]);
const pathInput = z.string().min(1).max(32_768).refine((value) => !value.includes("\0"), "Path must not contain NUL.");
const remoteIdInput = z.string().trim().min(1).max(512);
const fingerprintListInput = z.array(z.string().trim().min(1).max(512)).max(500);
const pathListInput = z.array(pathInput).min(1).max(500);
const managedSkillIdInput = z.string().trim().min(1).max(80)
  .regex(/^[a-z0-9._-]+$/)
  .refine((value) => value !== "." && value !== "..", "Invalid managed Skill id.");

/** A Skill written from text, such as a promoted experience card or user-authored Skill. `id` becomes the library ID and the `name` in SKILL.md. */
export interface LibrarySkillDraft { id: string; description: string; body: string; originLabel?: string }
/** `conflict`: the library already has a different Skill with this ID; nothing was written. */
export interface LibrarySkillCreateResult { status: "imported" | "existing" | "conflict"; managedId: string }

const librarySkillDraftInput = z.object({
  id: z.string().trim().min(1).max(80).regex(/^[a-z0-9][a-z0-9._-]*$/),
  description: z.string().trim().min(1).max(1024),
  body: z.string().trim().min(1).max(100_000),
  originLabel: z.string().trim().min(1).max(64).optional(),
}).strict();
const installTargetInput = z.enum(SKILL_INSTALL_TARGETS);
const installTargetsInput = z.array(installTargetInput).max(SKILL_INSTALL_TARGETS.length);
const adoptLocalInput = z
  .union([
    z.tuple([pathInput]),
    z.tuple([pathInput, installTargetInput.optional()]),
  ])
  .transform((input): [string, SkillInstallTarget | undefined] => [input[0], input[1]]);
const relativeSkillPathInput = z.string().trim().min(1).max(512).refine((value) => !value.includes("\0"), "Path must not contain NUL.");
const readSkillFileInput = z.tuple([pathInput, relativeSkillPathInput]);
const updateSkillFileInput = z.tuple([managedSkillIdInput, relativeSkillPathInput, z.string().max(262_144)]);
const updateTargetsInput = z
  .union([
    z.tuple([managedSkillIdInput, installTargetsInput]),
    z.tuple([managedSkillIdInput, installTargetsInput, installTargetsInput]),
  ])
  .transform((input): [string, SkillInstallTarget[], SkillInstallTarget[]] => [
    input[0],
    input[1],
    input[2] ?? [],
  ]);
const discoveryQueryInput = z.object({
  page: z.number().int().min(0).max(10_000),
  query: z.string().max(500).transform((value) => value.trim()),
}).strict();
const aiDiscoveryInput = z.object({
  query: z.string().trim().min(1).max(1_000),
  language: z.enum(["en", "zh"]),
}).strict();
const optionalRefreshInput = z
  .union([z.tuple([]), z.tuple([z.boolean().optional()])])
  .transform((input): [boolean] => [input[0] ?? false]);
const discoveredSkillIdInput = z.string().trim().min(1).max(512).refine((value) => {
  if (value.includes("\0") || value.includes("\\")) return false;
  const segments = value.split("/");
  return segments.length === 3 && segments.every((segment) => segment && segment !== "." && segment !== "..");
}, "Invalid skills.sh Skill id.");
const optionalBooleanInput = z
  .union([z.tuple([pathInput]), z.tuple([pathInput, z.boolean().optional()])])
  .transform((input): [string, boolean] => [input[0], input[1] ?? false]);
export const SKILLS_IPC = {
  list: defineIpcRequest("skills:list", noInput),
  listImportCandidates: defineIpcRequest("skills:import-candidates", optionalRefreshInput),
  importLocal: defineIpcRequest("skills:import-local", z.tuple([pathListInput])),
  adoptLocal: defineIpcRequest("skills:adopt-local", adoptLocalInput),
  importFolder: defineIpcRequest("skills:import-folder", noInput),
  listFiles: defineIpcRequest("skills:list-files", z.tuple([pathInput])),
  readFile: defineIpcRequest("skills:read-file", readSkillFileInput),
  updateFile: defineIpcRequest("skills:update-file", updateSkillFileInput),
  openFile: defineIpcRequest("skills:open-file", z.tuple([pathInput])),
  updateTargets: defineIpcRequest("skills:update-targets", updateTargetsInput),
  listDiscovered: defineIpcRequest("skills:discover-list", z.tuple([discoveryQueryInput])),
  aiSearchDiscovered: defineIpcRequest("skills:discover-ai-search", z.tuple([aiDiscoveryInput])),
  getDiscovered: defineIpcRequest("skills:discover-detail", z.tuple([discoveredSkillIdInput])),
  importDiscovered: defineIpcRequest("skills:discover-import", z.tuple([discoveredSkillIdInput])),
  create: defineIpcRequest("skills:create", z.tuple([librarySkillDraftInput])),
  getSyncSnapshot: defineIpcRequest("skills:sync-snapshot", noInput),
  upload: defineIpcRequest("skills:sync-upload", optionalBooleanInput),
  install: defineIpcRequest("skills:sync-install", z.tuple([remoteIdInput])),
  downloadMany: defineIpcRequest("skills:sync-download-many", z.tuple([fingerprintListInput])),
  deleteMany: defineIpcRequest("skills:sync-delete-many", z.tuple([fingerprintListInput])),
  getVersion: defineIpcRequest("skills:sync-get-version", z.tuple([remoteIdInput])),
  getDiff: defineIpcRequest("skills:sync-diff", z.tuple([pathInput.nullable(), remoteIdInput.nullable()])),
  copySetupSql: defineIpcRequest("skills:sync-copy-setup-sql", noInput),
  copyPath: defineIpcRequest("skills:copy-path", z.tuple([pathInput])),
  reveal: defineIpcRequest("skills:reveal", z.tuple([pathInput])),
  delete: defineIpcRequest("skills:delete", z.tuple([pathInput])),
  listTriggers: defineIpcRequest("skills:list-triggers", z.tuple([z.number().int().min(1).max(3650)])),
} as const;
