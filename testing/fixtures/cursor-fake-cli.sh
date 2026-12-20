#!/bin/sh

set -u

version="${BRIDGE_CURSOR_FAKE_VERSION-2026.07.23-e383d2b}"
mode="${BRIDGE_CURSOR_FAKE_MODE:-protocol}"
agent_name="${BRIDGE_CURSOR_FAKE_AGENT_NAME:-Cursor Agent}"

if [ -r "${0}.fixture-config" ]; then
    {
        IFS= read -r version
        IFS= read -r mode
        IFS= read -r agent_name
    } < "${0}.fixture-config"
fi

if [ "${1:-}" = "--version" ]; then
    if [ -z "$version" ]; then
        printf 'unknown command\n' >&2
        exit 1
    fi
    printf '%s\n' "$version"
    exit 0
fi

if [ "$mode" = "terminal" ] || [ "${1:-}" != "acp" ]; then
    printf '\033[?1049h\033[2J\033[H'
    printf 'Cursor Agent %s\n' "$version"
    IFS= read -r _ignored
    printf '\033[1;32m>\033[0m thinking...\n'
    exit 1
fi

initialize_result() {
    printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1,' "$1"
    printf '"agentInfo":{"name":"%s","version":"%s"},' "$agent_name" "$version"
    printf '"agentCapabilities":{"loadSession":true,'
    printf '"sessionCapabilities":{"list":{}},'
    printf '"promptCapabilities":{"image":true,"audio":false,"embeddedContext":false}},'
    printf '"authMethods":[{"id":"cursor_login","name":"Log in with Cursor",'
    printf '"description":"Run the login command in a terminal"}]}}\n'
}

config_options() {
    printf '"configOptions":[{"id":"model","name":"Model","category":"model","type":"select",'
    printf '"currentValue":"%s","options":[' "$1"
    printf '{"value":"cheetah","name":"Cheetah"},'
    printf '{"value":"composer-1","name":"Composer 1"},'
    printf '{"value":"claude-4.5-sonnet","name":"Claude 4.5 Sonnet"}]},'
    printf '{"id":"thinking","name":"Thinking","category":"thoughtLevel","type":"boolean",'
    printf '"currentValue":true}]'
}

new_session_result() {
    printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"%s",' \
        "$1" "${BRIDGE_CURSOR_FAKE_SESSION_ID:-cursor-session}"
    printf '"modes":{"currentModeId":"plan","availableModes":['
    printf '{"id":"agent","name":"Agent"},{"id":"plan","name":"Plan"},{"id":"ask","name":"Ask"}]},'
    config_options "composer-1"
    printf '}}\n'
}

answered=0
pending_new=""

while IFS= read -r line; do
    if [ -r "${0}.fixture-config" ]; then
        printf '%s\n' "$line" >> "${0}.requests"
    fi
    id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)","method".*/\1/p')
    case "$line" in
        *'"method":"initialize"'*)
            initialize_result "$id"
            if [ "$mode" = "vendor_traffic" ]; then
                printf '{"jsonrpc":"2.0","id":"cursor-ask-1","method":"cursor/ask_question",'
                printf '"params":{"question":"Which package should I change?"}}\n'
                printf '{"jsonrpc":"2.0","method":"cursor/update_todos",'
                printf '"params":{"todos":[{"id":"1","title":"Read the module"}]}}\n'
            fi
            ;;
        *'"id":"cursor-ask-1"'*)
            answered=1
            if [ -n "$pending_new" ]; then
                new_session_result "$pending_new"
                pending_new=""
            fi
            ;;
        *'"method":"session/new"'*)
            case "$mode" in
                needs_login)
                    printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32000,' "$id"
                    printf '"message":"Authentication required"}}\n'
                    ;;
                vendor_traffic)
                    if [ "$answered" = "1" ]; then
                        new_session_result "$id"
                    else
                        pending_new="$id"
                    fi
                    ;;
                *)
                    new_session_result "$id"
                    ;;
            esac
            ;;
        *'"method":"session/set_config_option"'*)
            value=$(printf '%s' "$line" | sed -n 's/.*"value":"\([^"]*\)".*/\1/p')
            printf '{"jsonrpc":"2.0","id":"%s","result":{' "$id"
            config_options "$value"
            printf '}}\n'
            printf '{"jsonrpc":"2.0","method":"cursor/config_echo",'
            printf '"params":{"value":"%s"}}\n' "$value"
            ;;
        *'"method":"session/prompt"'*)
            printf '{"jsonrpc":"2.0","id":"%s","result":{"stopReason":"end_turn"}}\n' "$id"
            ;;
        *)
            ;;
    esac
done
