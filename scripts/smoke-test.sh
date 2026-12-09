#!/usr/bin/env bash
set -euo pipefail

: "${API_BASE_URL:?Set API_BASE_URL to the Worker origin, for example https://api.example.com}"
: "${ACCESS_TOKEN:?Set ACCESS_TOKEN to a test account bearer token}"
: "${STORY_MEDIA_FILE:?Set STORY_MEDIA_FILE to a small local photo or video file}"
: "${STORY_MEDIA_TYPE:?Set STORY_MEDIA_TYPE to the file MIME type}"
: "${SMOKE_PROFILE_DISPLAY_NAME:?Set an explicit display name to write to the profile}"
: "${SMOKE_CONFIRM_PRODUCTION:?Set SMOKE_CONFIRM_PRODUCTION=I_UNDERSTAND_THIS_WRITES_TO_PRODUCTION}"

if [[ "$SMOKE_CONFIRM_PRODUCTION" != "I_UNDERSTAND_THIS_WRITES_TO_PRODUCTION" ]]; then
  echo "Refusing to run: this script creates stories and updates a profile." >&2
  exit 2
fi

if [[ ! -f "$STORY_MEDIA_FILE" ]]; then
  echo "STORY_MEDIA_FILE does not exist." >&2
  exit 2
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "Install jq to parse the Worker responses." >&2
  exit 2
fi

case "$STORY_MEDIA_TYPE" in
  image/jpeg|image/png|image/webp|video/mp4|video/quicktime) ;;
  *)
    echo "Unsupported STORY_MEDIA_TYPE: $STORY_MEDIA_TYPE" >&2
    exit 2
    ;;
esac

API_BASE_URL="${API_BASE_URL%/}"
SMOKE_MARKER="${SMOKE_MARKER:-mboa-smoke-$(date -u +%Y%m%dT%H%M%SZ)-$$}"
SMOKE_STORY_TEXT="${SMOKE_STORY_TEXT:-Diagnostic story $SMOKE_MARKER}"
SMOKE_MAX_TIME_SECONDS="${SMOKE_MAX_TIME_SECONDS:-180}"
umask 077
TEMP_DIR="$(mktemp -d)"
RESPONSE_FILE="$TEMP_DIR/response.json"
CURL_ERROR_FILE="$TEMP_DIR/curl-error.txt"
AUTH_CONFIG="$TEMP_DIR/curl-auth.conf"
printf 'header = "Authorization: Bearer %s"\n' "$ACCESS_TOKEN" >"$AUTH_CONFIG"
trap 'rm -rf "$TEMP_DIR"' EXIT

LAST_STATUS=''
LAST_DURATION=''
LAST_BODY=''
BODY_FILTER=''
BODY_FILTER_ARGS=()

request() {
  local label="$1"
  shift
  local curl_result=''
  local curl_exit=0

  curl_result="$(curl --config "$AUTH_CONFIG" --silent --show-error \
    --max-time "$SMOKE_MAX_TIME_SECONDS" \
    --output "$RESPONSE_FILE" \
    --write-out '%{http_code}\t%{time_total}' \
    "$@" 2>"$CURL_ERROR_FILE")" || curl_exit=$?

  LAST_STATUS="${curl_result%%$'\t'*}"
  LAST_DURATION="${curl_result#*$'\t'}"
  [[ -n "$LAST_STATUS" ]] || LAST_STATUS='000'
  [[ -n "$LAST_DURATION" ]] || LAST_DURATION='unavailable'
  LAST_BODY=''
  [[ ! -f "$RESPONSE_FILE" ]] || LAST_BODY="$(<"$RESPONSE_FILE")"

  local display_body="$LAST_BODY"
  if [[ -n "$BODY_FILTER" && -n "$LAST_BODY" ]]; then
    display_body="$(jq -c "${BODY_FILTER_ARGS[@]}" "$BODY_FILTER" "$RESPONSE_FILE" 2>/dev/null || true)"
    [[ -n "$display_body" ]] || display_body='[response body was not valid JSON]'
  elif [[ ${#display_body} -gt 2500 ]]; then
    display_body="${display_body:0:2500}…[truncated]"
  fi

  printf '\n== %s ==\nstatus=%s duration_seconds=%s\nbody=%s\n' \
    "$label" "$LAST_STATUS" "$LAST_DURATION" "${display_body:-<empty>}"
  BODY_FILTER=''
  BODY_FILTER_ARGS=()

  if [[ "$curl_exit" -ne 0 ]]; then
    printf 'curl_transport_error=true curl_exit_code=%s\n' "$curl_exit"
  fi
}

is_success_status() {
  [[ "$1" =~ ^2[0-9][0-9]$ ]]
}

MEDIA_PAYLOAD="$(jq -cn \
  --arg type "$([[ "$STORY_MEDIA_TYPE" == video/* ]] && echo video || echo photo)" \
  --arg contentType "$STORY_MEDIA_TYPE" \
  --arg caption "$SMOKE_MARKER" \
  --argjson durationSeconds "${SMOKE_VIDEO_SECONDS:-1}" \
  'if $type == "video"
   then {type: $type, contentType: $contentType, caption: $caption, durationSeconds: $durationSeconds}
   else {type: $type, contentType: $contentType, caption: $caption}
   end')"

BODY_FILTER='if .data.upload? then .data.upload.uploadUrl = "[redacted signed upload URL]" else . end'
request "create media upload" \
  -X POST "$API_BASE_URL/api/stories" \
  -H 'Content-Type: application/json' \
  --data-binary "$MEDIA_PAYLOAD"
if ! is_success_status "$LAST_STATUS"; then
  echo "Could not create a signed media upload; stopping before uploading the file." >&2
  exit 1
fi

MEDIA_STORY_ID="$(jq -er '.data.upload.storyId' <<<"$LAST_BODY")"
MEDIA_UPLOAD_URL="$(jq -er '.data.upload.uploadUrl' <<<"$LAST_BODY")"

BODY_FILTER='if .data.story? then .data.story.mediaUrl = "[redacted signed media URL]" else . end'
request "upload story media" \
  -X PUT "$MEDIA_UPLOAD_URL" \
  -H "Content-Type: $STORY_MEDIA_TYPE" \
  --data-binary "@$STORY_MEDIA_FILE"
MEDIA_UPLOAD_STATUS="$LAST_STATUS"

BODY_FILTER='if .data.story? then .data.story.mediaUrl = "[redacted signed media URL]" else . end'
request "publish text story" \
  -X POST "$API_BASE_URL/api/stories" \
  -H 'Content-Type: application/json' \
  --data-binary "$(jq -cn --arg text "$SMOKE_STORY_TEXT $SMOKE_MARKER" \
    --arg caption "$SMOKE_MARKER" \
    '{type:"text", text:$text, caption:$caption, backgroundColor:"#155B45", pattern:"none", font:"sans"}')"
TEXT_STORY_STATUS="$LAST_STATUS"

BODY_FILTER='.data | {myStories: [.myStories[]? | select(.id == $mediaId or (.text // "" | contains($marker)))], cursor}'
BODY_FILTER_ARGS=(--arg mediaId "$MEDIA_STORY_ID" --arg marker "$SMOKE_MARKER")
request "verify stories in feed" \
  -G "$API_BASE_URL/api/stories/feed" \
  --data-urlencode 'since=0'
STORY_FEED_STATUS="$LAST_STATUS"
MEDIA_PERSISTED=false
TEXT_PERSISTED=false
if [[ -n "$LAST_BODY" ]] && jq -e --arg id "$MEDIA_STORY_ID" \
  'any(.data.myStories[]?; .id == $id)' <<<"$LAST_BODY" >/dev/null; then
  MEDIA_PERSISTED=true
fi
if [[ -n "$LAST_BODY" ]] && jq -e --arg marker "$SMOKE_MARKER" \
  'any(.data.myStories[]?; (.text // "") | contains($marker))' <<<"$LAST_BODY" >/dev/null; then
  TEXT_PERSISTED=true
fi
printf 'media_upload_status=%s media_story_persisted=%s\n' "$MEDIA_UPLOAD_STATUS" "$MEDIA_PERSISTED"
printf 'text_story_status=%s text_story_persisted=%s\n' "$TEXT_STORY_STATUS" "$TEXT_PERSISTED"

PROFILE_PAYLOAD="$(jq -cn \
  --arg displayName "$SMOKE_PROFILE_DISPLAY_NAME" \
  --arg about "${SMOKE_PROFILE_ABOUT:-}" \
  'if $about == "" then {displayName:$displayName} else {displayName:$displayName, about:$about} end')"
request "update profile" \
  -X PATCH "$API_BASE_URL/api/me" \
  -H 'Content-Type: application/json' \
  --data-binary "$PROFILE_PAYLOAD"
PROFILE_UPDATE_STATUS="$LAST_STATUS"

BODY_FILTER='.data.user | {displayName, about, avatarUrl, emailMasked, emailVerified}'
request "verify profile from server" \
  "$API_BASE_URL/api/me"
PROFILE_GET_STATUS="$LAST_STATUS"
PROFILE_PERSISTED=false
if [[ -n "$LAST_BODY" ]] && jq -e --arg displayName "$SMOKE_PROFILE_DISPLAY_NAME" \
  '.data.user.displayName == $displayName' <<<"$LAST_BODY" >/dev/null; then
  PROFILE_PERSISTED=true
fi
printf 'profile_update_status=%s profile_persisted=%s profile_read_status=%s\n' \
  "$PROFILE_UPDATE_STATUS" "$PROFILE_PERSISTED" "$PROFILE_GET_STATUS"

if { ! is_success_status "$MEDIA_UPLOAD_STATUS" && "$MEDIA_PERSISTED" == true; } \
  || { ! is_success_status "$TEXT_STORY_STATUS" && "$TEXT_PERSISTED" == true; } \
  || { ! is_success_status "$PROFILE_UPDATE_STATUS" && "$PROFILE_PERSISTED" == true; }; then
  echo "DIAGNOSIS: at least one write persisted even though its action returned a non-2xx response."
fi

if ! is_success_status "$MEDIA_UPLOAD_STATUS" \
  || ! is_success_status "$TEXT_STORY_STATUS" \
  || ! is_success_status "$STORY_FEED_STATUS" \
  || ! is_success_status "$PROFILE_UPDATE_STATUS" \
  || ! is_success_status "$PROFILE_GET_STATUS" \
  || "$MEDIA_PERSISTED" != true \
  || "$TEXT_PERSISTED" != true \
  || "$PROFILE_PERSISTED" != true; then
  exit 1
fi

echo "All smoke-test actions returned 2xx and were confirmed by subsequent reads."
