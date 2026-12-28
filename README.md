# Gadget Skills for Coding Agents

Two skills for coding agents such as Claude Code, Cursor, and Codex: one for building applications on [Gadget](https://gadget.dev), and one for moving a Gadget app to another platform.

## Installation

```bash
npx skills add gadget-inc/skills --skill gadget-best-practices
npx skills add gadget-inc/skills --skill gadget-migration
```

The [`skills` installer](https://github.com/vercel-labs/skills) supports Claude Code, Cursor, Codex, and [many other agents](https://github.com/vercel-labs/skills/blob/main/docs/agents.md).

## Usage

`gadget-best-practices` automatically activates when working on Gadget projects or when you mention keywords like "Gadget app", "Shopify app", or "multi-tenancy". `gadget-migration` activates when you move an app off Gadget, or fix an app that was moved.

You can also ask your agent to use a skill by name. In Claude Code, load them with:
```bash
/gadget-best-practices
/gadget-migration
```

**Example queries:**
- "Add a bundle model with required name and discountPercentage fields that has many products"
- "Build a top 10 leaderboard where each completed challenge counts for one point. Use a computed view to aggregate leaderboard data"
- "Create a publish action for the post model that sets publishedAt and status to published"
- "Build a form to edit user profiles with name, email, and avatar upload"
- "Add a POST route for /webhook/stripe that verifies signatures and enqueues processing"
- "Move this Gadget app to Render, with its background actions on BullMQ"

More detail is a good thing, and using Gadget terminology when you know what you want is helpful!

## What's included?

- **gadget-best-practices:** reference documentation covering data modeling, actions, routes, access control, Shopify/BigCommerce integrations, React hooks, deployment, and more.
- **gadget-migration:** moving a Gadget app to another platform. It includes:
  - an inventory script that lists everything a move has to replace
  - a preflight script that checks the new app for mistakes that break a deploy or lose webhooks, and a SQL script that checks its database
  - verification for Shopify webhooks, app proxy requests, session tokens, and extension tokens that runs on any JavaScript runtime
  - tested patterns for shop tenancy, background jobs, webhook ordering, and the Shopify token handoff
  - references for Vercel, Render, Railway, Fly.io, Google Cloud, AWS, Azure, Supabase, Cloudflare, Hookdeck, Inngest, and Trigger.dev

See [tests/README.md](./tests/README.md) for how the `gadget-migration` code is tested. Its unit tests run on every pull request.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines on adding new reference documentation.

## Support

- [Gadget Documentation](https://docs.gadget.dev)
- [Gadget Discord Community](https://ggt.link/discord)
