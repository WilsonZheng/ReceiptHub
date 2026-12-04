# receipthub-ai

The only server-side piece of ReceiptHub: a Vercel function at
`https://receipthub-ai.vercel.app/api/ai` that lets the app use Wilson's AI gateway
without the gateway's app token ever reaching a browser.

1. The app sends its OpenAI-style chat request with `Authorization: Bearer <unlock password>`
   (the fine-grained GitHub token every device already stores to sync with the data repo).
2. The function calls `GET /repos/WilsonZheng/ReceiptHub-data` with that token and accepts it
   only for this private repo with push permission (cached for 10 minutes per token).
3. It forwards the body to `${RH_GATEWAY_URL}/chat/completions` with the `receipthub` app token
   from `RH_GATEWAY_TOKEN`, and returns the gateway's status, body and `Retry-After`.

Anything else gets 401 `device_not_verified`. A rejected app token comes back as 502, never 401.

## Environment (Vercel project `receipthub-ai`, personal account)

| Name               | Value                                                                   |
| ------------------ | ----------------------------------------------------------------------- |
| `RH_GATEWAY_TOKEN` | sensitive; the server's `~/.config/codex-gateway/apps/receipthub.token` |
| `RH_GATEWAY_URL`   | optional; defaults to `https://158-178-140-162.sslip.io/v1`             |

Set the token without printing it:

```bash
ssh <gateway host> 'tr -d "\n\r " < ~/.config/codex-gateway/apps/receipthub.token' \
  | pnpm dlx vercel@latest env add RH_GATEWAY_TOKEN production --sensitive
```

## Deploy and test

```bash
cd ai-proxy && pnpm dlx vercel@latest deploy --prod   # git push does not deploy this
npx vitest run ai-proxy                               # from the repo root
```
