import { z } from "zod";

export const directoryInput = z.object({
  query: z.string().trim().max(254),
  selected: z.array(z.string()),
});
export const avatarOrigins = ["https://avatars.slack-edge.com", "https://secure.gravatar.com/avatar/"];
export const profileImage = z.union([
  z.string().startsWith(`${avatarOrigins[0]}/`),
  z.string().startsWith(avatarOrigins[1]),
]);
const person = z.object({
  email: z.email().max(254),
  name: z.string(),
  avatar: profileImage.optional(),
});
export const directoryResult = z.object({
  selected: z.array(person),
  matches: z.array(person),
  more: z.boolean(),
});
export type Person = z.output<typeof person>;
export type DirectoryInput = z.output<typeof directoryInput>;
export type DirectoryResult = z.output<typeof directoryResult>;
