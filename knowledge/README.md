# How to edit the bot's knowledge

This folder is what the WhatsApp assistant knows beyond the listings database.

- One file per topic. Each `## Heading` is one section the bot can look up.
- `Keywords:` under a heading lists extra search words, in Hinglish and Devanagari, separated by commas.
- **Any line that contains `[VERIFY]` is hidden from the bot.** These are facts I drafted but could
  not confirm. Rajaram ji should check each one, fix the text if needed, and delete `[VERIFY]`.
  Until then the bot hands those questions to him instead of answering.
- Prices and property details never go here. They come from the listings database only.
- Run `npm run knowledge` to see how many lines are still waiting for verification.
