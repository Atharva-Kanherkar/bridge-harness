#!/bin/sh
# A minimal Agent Client Protocol agent, for the process-lifecycle tests in
# bridge-core's acp_session module. It exists so those tests can watch a real
# child, a real process group, and real pipes without depending on a vendor
# binary being installed.
#
# Behaviour is chosen entirely by environment variables so one fixture covers
# every case. Request ids are echoed back by extracting the value between
# "id":" and ","method", which is exact: the protocol crate serializes a request
# as {"jsonrpc":"2.0","id":"<uuid>","method":"<name>","params":{...}}.

set -u

if [ -n "${BRIDGE_ACP_FAKE_PID_FILE:-}" ]; then
    printf '%s\n' "$$" > "$BRIDGE_ACP_FAKE_PID_FILE"
fi

# A group mate that outlives its parent unless the whole process group is
# signalled. The sleep duration doubles as a unique marker the test can pgrep.
if [ -n "${BRIDGE_ACP_FAKE_GRANDCHILD_SECONDS:-}" ]; then
    /bin/sleep "$BRIDGE_ACP_FAKE_GRANDCHILD_SECONDS" &
fi

idle() {
    while :; do
        /bin/sleep 60
    done
}

case "${BRIDGE_ACP_FAKE_MODE:-serve}" in
    silent)
        idle
        ;;
    banner)
        printf '%s\n' "${BRIDGE_ACP_FAKE_BANNER:-loading shell profile}"
        printf '%s\n' "${BRIDGE_ACP_FAKE_BANNER:-loading shell profile}"
        idle
        ;;
    noisy_exit)
        index=0
        while [ "$index" -lt "${BRIDGE_ACP_FAKE_STDERR_LINES:-4000}" ]; do
            printf 'fake agent stderr %s %s\n' "$index" "${BRIDGE_ACP_FAKE_MARKER:-marker}" >&2
            index=$((index + 1))
        done
        exit "${BRIDGE_ACP_FAKE_EXIT_CODE:-3}"
        ;;
    *)
        ;;
esac

while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)","method".*/\1/p')
    case "$line" in
        *'"method":"initialize"'*)
            if [ "${BRIDGE_ACP_FAKE_PROMPT_IMAGES:-}" = "1" ]; then
                prompt_caps=',"promptCapabilities":{"image":true}'
            else
                prompt_caps=''
            fi
            printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true%s},"agentInfo":{"name":"%s","version":"%s"},"authMethods":%s}}\n' \
                "$id" "$prompt_caps" "${BRIDGE_ACP_FAKE_AGENT_NAME:-fake-agent}" "${BRIDGE_ACP_FAKE_AGENT_VERSION:-0.0.1}" \
                "${BRIDGE_ACP_FAKE_AUTH_METHODS:-[]}"
            ;;
        *'"method":"authenticate"'*)
            # Record which method was asked for, then sign in for good.
            if [ -n "${BRIDGE_ACP_FAKE_AUTH_LOG:-}" ]; then
                printf '%s\n' "$line" | sed -n 's/.*"methodId":"\([^"]*\)".*/\1/p' >> "$BRIDGE_ACP_FAKE_AUTH_LOG"
            fi
            printf '{"jsonrpc":"2.0","id":"%s","result":{}}\n' "$id"
            ;;
        *'"method":"session/new"'*)
            if [ -n "${BRIDGE_ACP_FAKE_LOG:-}" ]; then
                printf '%s\n' "$line" >> "$BRIDGE_ACP_FAKE_LOG"
            fi
            if [ "${BRIDGE_ACP_FAKE_REQUIRE_AUTH:-}" = "1" ]; then
                printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32000,"message":"Authentication required"}}\n' "$id"
            elif [ -n "${BRIDGE_ACP_FAKE_SESSION_ERROR:-}" ]; then
                printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32603,"message":"%s"}}\n' "$id" "$BRIDGE_ACP_FAKE_SESSION_ERROR"
            elif [ -n "${BRIDGE_ACP_FAKE_CONFIG_DIR:-}" ]; then
                printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"%s","configOptions":%s}}\n' \
                    "$id" "${BRIDGE_ACP_FAKE_SESSION_ID:-fake-session}" "$(cat "$BRIDGE_ACP_FAKE_CONFIG_DIR/session.json")"
            else
                printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"%s"}}\n' \
                    "$id" "${BRIDGE_ACP_FAKE_SESSION_ID:-fake-session}"
            fi
            # BRIDGE_ACP_FAKE_STARTUP_COMMANDS=1 announces a command list right
            # after the session opens, before any prompt, as real agents do.
            if [ "${BRIDGE_ACP_FAKE_STARTUP_COMMANDS:-}" = "1" ] && [ "${BRIDGE_ACP_FAKE_REQUIRE_AUTH:-}" != "1" ] && [ -z "${BRIDGE_ACP_FAKE_SESSION_ERROR:-}" ]; then
                printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"fake-command","description":"A fake command"}]}}}\n' \
                    "${BRIDGE_ACP_FAKE_SESSION_ID:-fake-session}"
            fi
            ;;
        *'"method":"session/set_config_option"'*)
            # BRIDGE_ACP_FAKE_CONFIG_DIR holds the options an agent answers
            # with: <configId>-<value>.json when that choice reshapes them,
            # session.json otherwise. Every request is logged as configId=value.
            config=$(printf '%s' "$line" | sed -n 's/.*"configId":"\([^"]*\)".*/\1/p')
            value=$(printf '%s' "$line" | sed -n 's/.*"value":"\([^"]*\)".*/\1/p')
            printf '%s=%s\n' "$config" "$value" >> "$BRIDGE_ACP_FAKE_CONFIG_DIR/set.log"
            reply="$BRIDGE_ACP_FAKE_CONFIG_DIR/$config-$value.json"
            [ -f "$reply" ] || reply="$BRIDGE_ACP_FAKE_CONFIG_DIR/session.json"
            printf '{"jsonrpc":"2.0","id":"%s","result":{"configOptions":%s}}\n' "$id" "$(cat "$reply")"
            ;;
        *'"method":"session/prompt"'*)
            if [ -n "${BRIDGE_ACP_FAKE_LOG:-}" ]; then
                printf '%s\n' "$line" >> "$BRIDGE_ACP_FAKE_LOG"
            fi
            # BRIDGE_ACP_FAKE_PROMPT_LOG keeps every prompt request, one per
            # line, so a test can read exactly what the agent was sent.
            if [ -n "${BRIDGE_ACP_FAKE_PROMPT_LOG:-}" ]; then
                printf '%s\n' "$line" >> "$BRIDGE_ACP_FAKE_PROMPT_LOG"
            fi
            if [ "${BRIDGE_ACP_FAKE_DIE_ON_PROMPT:-}" = "1" ]; then
                printf 'the fake agent fell over %s\n' "${BRIDGE_ACP_FAKE_MARKER:-marker}" >&2
                exit "${BRIDGE_ACP_FAKE_EXIT_CODE:-9}"
            fi
            printf '{"jsonrpc":"2.0","id":"%s","result":{"stopReason":"end_turn"}}\n' "$id"
            ;;
        *'"method":"session/cancel"'*)
            if [ -n "${BRIDGE_ACP_FAKE_LOG:-}" ]; then
                printf '%s\n' "$line" >> "$BRIDGE_ACP_FAKE_LOG"
            fi
            ;;
        *)
            ;;
    esac
done
