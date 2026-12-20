export const keepsPrompts = (level: number) => level >= 3;

export function claudeCodeSnippet(base: string, token: string, level: number): string {
  return [
    "export CLAUDE_CODE_ENABLE_TELEMETRY=1",
    "export OTEL_LOGS_EXPORTER=otlp",
    "export OTEL_METRICS_EXPORTER=none",
    "export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf",
    `export OTEL_EXPORTER_OTLP_ENDPOINT=${base}`,
    `export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer ${token}"`,
    "export OTEL_METRICS_INCLUDE_REPOSITORY=true",
    `export OTEL_LOG_USER_PROMPTS=${keepsPrompts(level) ? 1 : 0}`,
  ].join("\n");
}

export function codexSnippet(base: string, token: string, level: number): string {
  return [
    "[otel]",
    `log_user_prompt = ${keepsPrompts(level)}`,
    `exporter = { otlp-http = { endpoint = "${base}/v1/logs", protocol = "binary", headers = { "Authorization" = "Bearer ${token}" } } }`,
  ].join("\n");
}
