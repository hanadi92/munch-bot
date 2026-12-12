{{- define "munch-bot.name" -}}
{{- .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "munch-bot.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "munch-bot.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{ include "munch-bot.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "munch-bot.selectorLabels" -}}
app.kubernetes.io/name: {{ include "munch-bot.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "munch-bot.secretName" -}}
{{- if .Values.secret.existingSecret -}}
{{- .Values.secret.existingSecret -}}
{{- else -}}
{{- include "munch-bot.fullname" . -}}
{{- end -}}
{{- end -}}

{{/* Names that must only ever come from the Secret, never from plain values. */}}
{{- define "munch-bot.secretKeys" -}}
DISCORD_TOKEN TOKEN_ENCRYPTION_KEY ANTHROPIC_API_KEY OPENAI_API_KEY LLM_API_KEY STT_API_KEY TTS_API_KEY
{{- end -}}

{{- define "munch-bot.checkEnv" -}}
{{- range $k := splitList " " (include "munch-bot.secretKeys" .) -}}
{{- if hasKey $.Values.env $k -}}
{{- fail (printf "%s is a secret: put it in the Secret (secret.existingSecret or secret.values), not in env" $k) -}}
{{- end -}}
{{- end -}}
{{- end -}}
