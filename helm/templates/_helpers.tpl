{{/* Object name: the release name, cut to the 63 characters Kubernetes allows. */}}
{{- define "market-maker.fullname" -}}
{{- printf "%.63s" .Release.Name | trimSuffix "-" -}}
{{- end -}}

{{/* Pod selector. Immutable once the Deployment exists, so it must stay as small as it is. */}}
{{- define "market-maker.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Selector plus descriptive labels, put on every object. */}}
{{- define "market-maker.labels" -}}
{{- $version := .Values.image.tag | trunc 63 | trimSuffix "-" -}}
{{ include "market-maker.selectorLabels" . }}
app.kubernetes.io/version: {{ $version | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{/* Pod-level restrictions; the argument is the numeric user and group id. */}}
{{- define "market-maker.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: {{ . }}
runAsGroup: {{ . }}
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{/* Container hardening shared by the bot and the smoke test. */}}
{{- define "market-maker.containerSecurityContext" -}}
readOnlyRootFilesystem: true
allowPrivilegeEscalation: false
capabilities:
  drop:
    - ALL
{{- end -}}

{{/* One HTTP probe; the argument is the entry of .Values.probes. */}}
{{- define "market-maker.probe" -}}
httpGet:
  path: {{ .path }}
  port: http
periodSeconds: {{ .periodSeconds }}
timeoutSeconds: {{ .timeoutSeconds }}
failureThreshold: {{ .failureThreshold }}
{{- end -}}

{{/* The base URL of trading's internal port, TRADING_URL. */}}
{{- define "market-maker.tradingUrl" -}}
http://{{ .Values.trading.host }}:{{ .Values.trading.port }}
{{- end -}}
