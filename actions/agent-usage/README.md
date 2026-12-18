# Bridge agent usage

Sends one CI agent run's model, tokens and cost to your Bridge team dashboard. It reads the agent's execution file at the end of the job and posts one OpenTelemetry log record to Bridge Cloud. Nothing from the conversation is sent.

Make an ingest key on the console's **Ingest keys** screen, store it as a repository secret, and add a step after the agent:

```yaml
- uses: anthropics/claude-code-action@v1
  id: claude
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}

- uses: Atharva-Kanherkar/bridge-harness/actions/agent-usage@main
  if: always()
  with:
    execution-file: ${{ steps.claude.outputs.execution_file }}
    endpoint: https://your-bridge-cloud.example.com
    ingest-key: ${{ secrets.BRIDGE_INGEST_KEY }}
```

What it sends: `harness`, `model`, input, output, cache-read and cache-creation tokens, the reported cost, the number of turns, the duration, and `github.repository`, `github.workflow`, `github.run_id` and `github.run_attempt`. A rerun of the same attempt is stored once.

It never fails the job. When it cannot send, it prints a warning with the reason or the HTTP status, and never the key, the file or the server's answer.
