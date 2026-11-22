# Scope matrix — tools → OAuth scopes

This document maps all **39 tools** in `ALL_TOOLS`
([src/tools/registry.ts](../src/tools/registry.ts), lines 60–105) to the OAuth
scopes each tool declares it needs. It is the authoritative, tool-level
counterpart to the scope-level catalogue in
[docs/research-and-plan.md](research-and-plan.md) Appendix B.

> **Provenance — read this before using the table.** No live Reddit credentials
> were available during implementation. **Every cell below is tagged
> `source-only`: the mapping is derived from each tool's declared
> `requiredScopes` in `src/tools/**`, not confirmed against the live Reddit API.
> No cell is `verified`, and no live verification is claimed.** A live scope
> probe is pending (instructions in [§ Live probe](#live-probe)). The
> `modconfig` question is specifically annotated in
> [§ modconfig](#modconfig-question).

## Tag legend

| Tag | Meaning |
|---|---|
| `verified` | Confirmed against a live `GET /api/v1/scopes` response using real credentials, with probe date recorded. **No cells are currently in this state.** |
| `source-only` | Derived from the tool's declared `requiredScopes` in source code. Static evidence only — no live confirmation. **All current cells.** |
| `unverified` | Conflicting or suspected mapping that needs investigation. **No cells are currently in this state.** |

`Evidence` cites the source file whose `requiredScopes` array is the basis for
the row. `Date` is when that source evidence was read (2026-11-22). Scopes are
requested at login per enabled gate via `computeScopesForGates()`
([src/config/index.ts](../src/config/index.ts)); the matrix records what each
tool *declares*, which is also what `tools/list` filtering uses.

## Matrix (ALL_TOOLS order)

| # | Tool | Domain | Gate | User auth | Required scopes (each `source-only`, 2026-11-22) | Evidence | Date |
|---:|---|---|---|---|---|---|---|
| 1 | `reddit_get_me` | read | — | yes | `identity` `source-only` | `src/tools/read/get-me.ts` | 2026-11-22 |
| 2 | `reddit_get_subreddit` | read | — | no | `read` `source-only` | `src/tools/read/get-subreddit.ts` | 2026-11-22 |
| 3 | `reddit_get_subreddit_rules` | read | — | no | `read` `source-only` | `src/tools/read/get-subreddit-rules.ts` | 2026-11-22 |
| 4 | `reddit_list_posts` | read | — | no | `read` `source-only` | `src/tools/read/list-posts.ts` | 2026-11-22 |
| 5 | `reddit_get_post` | read | — | no | `read` `source-only` | `src/tools/read/get-post.ts` | 2026-11-22 |
| 6 | `reddit_get_comments` | read | — | no | `read` `source-only` | `src/tools/read/get-comments.ts` | 2026-11-22 |
| 7 | `reddit_search_posts` | read | — | no | `read` `source-only` | `src/tools/read/search-posts.ts` | 2026-11-22 |
| 8 | `reddit_search_subreddits` | read | — | no | `read` `source-only` | `src/tools/read/search-subreddits.ts` | 2026-11-22 |
| 9 | `reddit_get_user` | read | — | no | `read` `source-only` | `src/tools/read/get-user.ts` | 2026-11-22 |
| 10 | `reddit_get_user_content` | read | — | no | `read` `source-only` | `src/tools/read/get-user-content.ts` | 2026-11-22 |
| 11 | `reddit_get_my_subscriptions` | read | — | yes | `mysubreddits` `source-only` | `src/tools/read/get-my-subscriptions.ts` | 2026-11-22 |
| 12 | `reddit_get_my_saved` | read | — | yes | `history` `source-only` | `src/tools/read/get-my-saved.ts` | 2026-11-22 |
| 13 | `reddit_get_inbox` | read | — | yes | `privatemessages` `source-only` | `src/tools/read/get-inbox.ts` | 2026-11-22 |
| 14 | `reddit_get_flair_options` | read | — | yes | `read` `source-only` | `src/tools/read/get-flair-options.ts` | 2026-11-22 |
| 15 | `reddit_submit_post` | write | write | yes | `submit` `source-only` | `src/tools/write/submit-post.ts` | 2026-11-22 |
| 16 | `reddit_submit_comment` | write | write | yes | `submit` `source-only` | `src/tools/write/submit-comment.ts` | 2026-11-22 |
| 17 | `reddit_edit_content` | write | write | yes | `edit` `source-only` | `src/tools/write/edit-content.ts` | 2026-11-22 |
| 18 | `reddit_delete_content` | write | write | yes | `edit` `source-only` | `src/tools/write/delete-content.ts` | 2026-11-22 |
| 19 | `reddit_send_message` | write | messages | yes | `privatemessages` `source-only` | `src/tools/write/send-message.ts` | 2026-11-22 |
| 20 | `reddit_mark_inbox_read` | write | write | yes | `privatemessages` `source-only` | `src/tools/write/mark-inbox-read.ts` | 2026-11-22 |
| 21 | `reddit_report_content` | write | write | yes | `report` `source-only` | `src/tools/write/report-content.ts` | 2026-11-22 |
| 22 | `reddit_vote` | interactions | interactions | yes | `vote` `source-only` | `src/tools/interactions/vote.ts` | 2026-11-22 |
| 23 | `reddit_save` | interactions | interactions | yes | `save` `source-only` | `src/tools/interactions/save.ts` | 2026-11-22 |
| 24 | `reddit_unsave` | interactions | interactions | yes | `save` `source-only` | `src/tools/interactions/unsave.ts` | 2026-11-22 |
| 25 | `reddit_subscribe` | interactions | interactions | yes | `subscribe` `source-only` | `src/tools/interactions/subscribe.ts` | 2026-11-22 |
| 26 | `reddit_unsubscribe` | interactions | interactions | yes | `subscribe` `source-only` | `src/tools/interactions/unsubscribe.ts` | 2026-11-22 |
| 27 | `reddit_mod_list_subreddits` | moderation | mod | yes | `mysubreddits` `source-only`; `modself` `source-only` | `src/tools/moderation/mod-list-subreddits.ts` | 2026-11-22 |
| 28 | `reddit_mod_get_queue` | moderation | mod | yes | `modposts` `source-only`; `read` `source-only` | `src/tools/moderation/mod-get-queue.ts` | 2026-11-22 |
| 29 | `reddit_mod_approve` | moderation | mod | yes | `modposts` `source-only` | `src/tools/moderation/mod-approve.ts` | 2026-11-22 |
| 30 | `reddit_mod_remove` | moderation | mod | yes | `modposts` `source-only` | `src/tools/moderation/mod-remove.ts` | 2026-11-22 |
| 31 | `reddit_mod_get_log` | moderation | mod | yes | `modlog` `source-only` | `src/tools/moderation/mod-get-log.ts` | 2026-11-22 |
| 32 | `reddit_mod_get_banned` | moderation | mod | yes | `modcontributors` `source-only` | `src/tools/moderation/mod-get-banned.ts` | 2026-11-22 |
| 33 | `reddit_mod_ban_user` | moderation | mod | yes | `modcontributors` `source-only` | `src/tools/moderation/mod-ban-user.ts` | 2026-11-22 |
| 34 | `reddit_mod_unban_user` | moderation | mod | yes | `modcontributors` `source-only` | `src/tools/moderation/mod-unban-user.ts` | 2026-11-22 |
| 35 | `reddit_mod_mute_user` | moderation | mod | yes | `modcontributors` `source-only` | `src/tools/moderation/mod-mute-user.ts` | 2026-11-22 |
| 36 | `reddit_mod_modmail_list` | moderation | mod | yes | `modmail` `source-only` | `src/tools/moderation/mod-modmail-list.ts` | 2026-11-22 |
| 37 | `reddit_mod_modmail_reply` | moderation | mod | yes | `modmail` `source-only` | `src/tools/moderation/mod-modmail-reply.ts` | 2026-11-22 |
| 38 | `reddit_mod_distinguish` | moderation | mod | yes | `modposts` `source-only` | `src/tools/moderation/mod-distinguish.ts` | 2026-11-22 |
| 39 | `reddit_mod_set_post_moderation` | moderation | mod | yes | `modposts` `source-only`; `modconfig` `source-only` (see [modconfig](#modconfig-question)) | `src/tools/moderation/mod-set-post-moderation.ts` | 2026-11-22 |

Counts: 14 read + 7 write + 5 interactions + 13 moderation = **39 tools**, all
`source-only`. No cells are `verified` or `unverified`.

## Scope → gate rollup (source-derived)

This is a cross-check of `computeScopesForGates()` in
[src/config/index.ts](../src/config/index.ts), not live evidence.

| Scope | Tools (see matrix rows) | Requested by gate | Status |
|---|---|---|---|
| `identity` | 1 | always (user mode) | `source-only` |
| `read` | 2–10, 14, 28 | always (base) | `source-only` |
| `history` | 12 | always (base) | `source-only` |
| `mysubreddits` | 11, 27 | always (base) / `mod` | `source-only` |
| `privatemessages` | 13, 19, 20 | always (base) / `messages`, `write` | `source-only` |
| `submit` | 15, 16 | `write` | `source-only` |
| `edit` | 17, 18 | `write` | `source-only` |
| `report` | 21 | `write` | `source-only` |
| `vote` | 22 | `interactions` | `source-only` |
| `save` | 23, 24 | `interactions` | `source-only` |
| `subscribe` | 25, 26 | `interactions` | `source-only` |
| `modposts` | 28, 29, 30, 38, 39 | `mod` | `source-only` |
| `modlog` | 31 | `mod` | `source-only` |
| `modcontributors` | 32–35 | `mod` | `source-only` |
| `modmail` | 36, 37 | `mod` | `source-only` |
| `modself` | 27 | `mod` | `source-only` |
| `modconfig` | 39 | `mod` | `source-only` (see below) |

`flair`, `modflair`, `modwiki`, `wikiedit`, `wikiread`, `account`, `creddits`,
`livemanage`, `structuredreplies` are not used by any v1 tool
([Appendix B](research-and-plan.md#appendix-b--oauth-scope-matrix)).

## modconfig question

`reddit_mod_set_post_moderation` (row 39) declares `modconfig` in addition to
`modposts`, for the NSFW/spoiler state changes. The research plan's Appendix A
marked this "verify" and [docs/architecture.md](architecture.md) listed it as a
Stage 1 probe item.

**Current status:** source-derived only. The mapping comes from the tool's
declared `requiredScopes` in
`src/tools/moderation/mod-set-post-moderation.ts`; it has **not** been confirmed
against the live Reddit API, so both its `modconfig` and `modposts` cells remain
`source-only`. Do not treat it as verified until the live probe below is run and
the result recorded.

## Live probe

A live scope probe is **pending** — no Reddit credentials were available during
implementation, so no live verification has been performed. With real
credentials configured (`REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, and a user
refresh token via `npm run login` or `REDDIT_REFRESH_TOKEN`), run:

```bash
npm run build && node dist/cli.js scopes
# or: npm run doctor   (shows the scopes actually granted at login)
```

`reddit-mcp-cli scopes` calls `GET /api/v1/scopes` with the user token and
prints a stable, name-sorted, **secret-free** enumeration (scope name + Reddit's
public description). No token, client secret, or Authorisation header value is
printed.

To close the gaps:

1. Run the probe and keep the output with the probe date.
2. For each row above, confirm that every declared scope appears in the live
   catalogue. Confirm granted scopes with `npm run doctor`.
3. Change confirmed cells from `source-only` to `verified` and record the probe
   date in the `Date` column. Investigate any mismatch and tag it `unverified`
   until resolved.
4. Update [CHANGELOG.md](../CHANGELOG.md) → *Live verification gaps* and the
   annotations in [docs/research-and-plan.md](research-and-plan.md) and
   [docs/architecture.md](architecture.md) accordingly.

## Related

- [docs/research-and-plan.md](research-and-plan.md) Appendix B — scope-level catalogue
- [docs/runbooks/token-revocation.md](runbooks/token-revocation.md) — rotation/revocation and `scopes` probe usage
- [CHANGELOG.md](../CHANGELOG.md) — tracked live verification gaps
