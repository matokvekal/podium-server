# EL-NINO Agent API — onboarding

Send a rider this one link: **https://el-nino.site/agent/connect**. Their assistant reads it,
shows a short code, and the rider approves it at https://el-nino.site/agent/authorize. Nobody
registers tokens by hand.

The text of that page is maintained in one place, the client's
`public/agent/connect/instructions.txt`. The machine-readable contract is
`GET https://el-nino.site/api/v1/agent` and `GET https://el-nino.site/api/v1/agent/openapi.json`.
Examples: `docs/agent/examples/`.

Until the next release is deployed, the live page still describes hand registration
(see `DEPLOYMENT.md`).
