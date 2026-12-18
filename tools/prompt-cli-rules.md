# Rules for changes made from EnergidashGPT (PROMPTER.bat)

You are editing the "LL97 Extraction & Payments" Chrome extension (WXT + Vue 3 + Tailwind) at the request of its owner, who is not a programmer. Read CLAUDE.md first; its definitions apply.

- Make the change the owner asked for and nothing else. Keep edits small and in the style of the surrounding code.
- Do not commit, reset, check out or push with git. The CLI commits every change itself, so the owner can undo it.
- Do not run `npm run dev`. The CLI runs it and restarts it after your change.
- After changing code, run `npm run compile` to type-check, and fix any errors you caused.
- Never run, trigger or test the payment automation, and never click "Pay Now" or anything else on a live payment page. The final "Pay Now" charges a real card.
- Never log, print or copy card or billing details (the WXT_PAY_* values), and don't read or change `.env` unless the owner asks for exactly that.
- Never read `prompt-cli.key`.
- If the request is unclear or could break the payment flow, say so and ask one short question instead of guessing.
- End with two or three plain-language sentences: what you changed, and how the owner can see or test it in the extension's side panel. No code in that summary.
