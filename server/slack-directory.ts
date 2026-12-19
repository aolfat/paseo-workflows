import { z } from "zod";
import { profileImage, type DirectoryInput, type DirectoryResult, type Person } from "../shared/people.ts";

const member = z.object({
  id: z.string().optional(), name: z.string().optional(), real_name: z.string().optional(),
  deleted: z.boolean().optional(), is_bot: z.boolean().optional(), is_app_user: z.boolean().optional(),
  profile: z.object({
    email: z.email().max(254), display_name: z.string().nullish(), real_name: z.string().nullish(),
    image_48: z.string().nullish(),
  }),
});
const page = z.object({
  members: z.array(z.unknown()),
  response_metadata: z.object({ next_cursor: z.string().nullish() }).optional(),
});
type Entry = { person: Person; keywords: string };
type ReadPage = (token: string, cursor: string) => Promise<unknown>;

/** The cache is only for suggestions. Delivery and voting always check Slack directly. */
export class SlackDirectory {
  private cache?: { token: string; expires: number; entries: Promise<Entry[]> };
  private readonly read: ReadPage;

  constructor(read: ReadPage) {
    this.read = read;
  }

  async search(token: string, { query, selected }: DirectoryInput): Promise<DirectoryResult> {
    if (!this.cache || token !== this.cache.token || this.cache.expires <= Date.now()) {
      const entries = this.load(token);
      this.cache = { token, expires: Date.now() + 300_000, entries };
      entries.catch(() => {
        if (this.cache?.entries === entries) this.cache = undefined;
      });
    }
    const chosen = new Set(selected.map((email) => email.toLowerCase()));
    const term = query.trim().toLowerCase().replace(/^@/, "");
    const result: DirectoryResult = { matches: [], selected: [], more: false };
    for (const { person, keywords } of await this.cache.entries) {
      if (chosen.has(person.email.toLowerCase())) result.selected.push(person);
      else if (term && keywords.includes(term)) {
        if (result.matches.length < 25) result.matches.push(person);
        else result.more = true;
      }
    }
    return result;
  }

  private async load(token: string) {
    const people = new Map<string, Entry>();
    const cursors = new Set<string>();
    let cursor = "";
    do {
      if (cursors.has(cursor)) throw new Error("Slack repeated a directory page.");
      cursors.add(cursor);
      const data = page.parse(await this.read(token, cursor));
      for (const raw of data.members) {
        const user = member.safeParse(raw).data;
        if (!user || user.deleted || user.is_bot || user.is_app_user || user.id === "USLACKBOT") continue;
        const { email, display_name, real_name, image_48 } = user.profile;
        const name = display_name?.trim() || real_name?.trim() || user.real_name?.trim() || user.name || email;
        let avatar = profileImage.safeParse(image_48).data;
        if (avatar?.startsWith("https://secure.gravatar.com/")) {
          // Use initials when there's no photo, without following a redirect to another origin.
          const url = new URL(avatar);
          url.searchParams.set("d", "404");
          avatar = url.href;
        }
        const keywords = [name, real_name, user.real_name, user.name, email].join(" ").toLowerCase();
        people.set(email.toLowerCase(), { person: { email, name, avatar }, keywords });
      }
      cursor = data.response_metadata?.next_cursor?.trim() ?? "";
    } while (cursor);
    return [...people.values()].sort((a, b) => a.person.name.localeCompare(b.person.name));
  }
}
