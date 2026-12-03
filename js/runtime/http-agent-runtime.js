import { EVENTS } from "../core/event-constants.js";
import {
  edgeAffectsDataFlow,
  getEdgeContractEndpoints,
  getNodeTypeSpec,
  isExecutableNodeType
} from "../core/graph-semantics.js";
import { operationNeedsEntityId } from "../core/u2os-node-catalog.js";
import { NODE_TYPES } from "../core/types.js";
import { publish } from "../core/pan.js";
import { buildExecutionPlan } from "./execution-planner.js";
import { AgentRuntime } from "./agent-runtime.js";
import { bridgeClient } from "./u2os-bridge-client.js";

const toArray = (value) => (Array.isArray(value) ? value : []);
const makeRunId = (nodeId) => `http_${nodeId}_${Date.now()}_${Math.floor(Math.random() * 1_000)}`;
const asMessage = (error) => (error instanceof Error ? error.message : String(error));
const asText = (value, fallback = "") => {
  const next = String(value ?? "").trim();
  return next || fallback;
};
const toPlainObject = (value) => (value != null && typeof value === "object" && !Array.isArray(value) ? value : {});
const compactText = (value, max = 420) => asText(value).replace(/\s+/g, " ").slice(0, max);

const getByPath = (value, rawPath) => {
  const path = asText(rawPath);
  if (!path) return undefined;
  const normalized = path.replace(/^\$\.?/, "");
  if (!normalized) return value;
  return normalized
    .split(".")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .reduce((current, segment) => (current == null ? undefined : current[segment]), value);
};

const setByPath = (target, rawPath, value) => {
  const path = asText(rawPath).replace(/^\$\.?/, "");
  if (!path) return;
  const segments = path
    .split(".")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!segments.length) return;

  let cursor = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const key = segments[index];
    if (!toPlainObject(cursor[key])) cursor[key] = {};
    cursor = cursor[key];
  }
  cursor[segments[segments.length - 1]] = value;
};

const normalizeMappings = (value) =>
  toArray(value)
    .map((entry) => ({
      from: asText(entry?.from ?? entry?.source ?? entry?.input),
      to: asText(entry?.to ?? entry?.target ?? entry?.field)
    }))
    .filter((entry) => entry.from && entry.to);

export class HttpAgentRuntime extends AgentRuntime {
  #endpoint = "/api/llm";

  constructor(options = {}) {
    super(options);
    if (options.endpoint) {
      this.#endpoint = String(options.endpoint);
    }
  }

  setEndpoint(endpoint) {
    if (!endpoint) return;
    this.#endpoint = String(endpoint);
  }

  getEndpoint() {
    return this.#endpoint;
  }

  cancelAll(_reason = "cancelled") {
    // HTTP fetches are cancelled via AbortSignal passed to runNode context.
    // Nothing to tear down here; individual run callers hold their own AbortController.
  }

  async runNode(nodeId, context = {}) {
    const node = this.store.getNode(nodeId);
    const runId = makeRunId(nodeId);
    const trigger = context.trigger ?? "manual";

    if (!node) {
      const message = `HTTP runtime failed: node ${nodeId} not found`;
      this.publish(this.events.RUNTIME_AGENT_RUN_FAILED, { nodeId, runId, reason: message, trigger });
      this.publish(this.events.RUNTIME_ERROR_APPENDED, {
        nodeId,
        nodeLabel: "Unknown node",
        runId,
        message,
        source: "http-runtime",
        at: new Date().toISOString()
      });
      return { ok: false, nodeId, runId, error: message };
    }

    if (!isExecutableNodeType(node.type)) {
      return {
        ok: false,
        nodeId,
        runId,
        error: `HTTP runtime skipped non-runnable node type ${node.type}`
      };
    }

    const plan = buildExecutionPlan(this.store.getDocument());
    const nodePlan = plan.nodes?.[nodeId];
    if (!nodePlan?.ready) {
      return {
        ok: false,
        nodeId,
        runId,
        error: nodePlan?.blockedReasons?.[0] ?? "Node blocked by planner",
        blockedReasons: nodePlan?.blockedReasons ?? []
      };
    }

    const providerSettings = {
      ...(context?.providerSettings ?? {})
    };
    const proxyToken = asText(providerSettings?.proxyToken);
    delete providerSettings.proxyToken;
    delete providerSettings.rememberApiKey;

    const requestPayload = {
      runId,
      trigger,
      node,
      nodePlan,
      context: {
        ...(context ?? {}),
        providerSettings
      }
    };

    this.publish(this.events.RUNTIME_AGENT_RUN_STARTED, { nodeId, runId, trigger, context, mode: "http" });

    try {
      const payload =
        node.type === NODE_TYPES.U2OS_MUTATE || node.type === NODE_TYPES.U2OS_EMIT
          ? await this.#executeU2osNode(node, nodePlan)
          : await this.#runNodeViaHttp(requestPayload, context?.abortSignal, { proxyToken });
      const output = payload?.output ?? {
        type: "http_runtime_output",
        summary: payload?.summary ?? `${node.label} completed via HTTP runtime`,
        generatedAt: new Date().toISOString()
      };

      const validation = this.validateOutput(node, output);
      if (!validation.valid) {
        throw new Error(`Output validation failed: ${validation.errors.join("; ")}`);
      }

      const confidence = Number.isFinite(Number(payload?.confidence)) ? Number(payload.confidence) : 0.75;
      const completedAt = new Date().toISOString();
      const latest = this.store.getNode(nodeId);

      this.publish(EVENTS.GRAPH_NODE_UPDATE_REQUESTED, {
        nodeId,
        patch: {
          data: {
            ...(latest?.data ?? {}),
            status: "completed",
            confidence,
            lastRunAt: completedAt,
            lastRunSummary: output.summary ?? payload?.summary ?? "Completed via HTTP runtime",
            lastOutput: output,
            runHistory: [
              {
                runId,
                status: "completed",
                summary: output.summary ?? payload?.summary ?? "Completed via HTTP runtime",
                confidence,
                at: completedAt
              },
              ...toArray(latest?.data?.runHistory)
            ].slice(0, 25),
            activityHistory: [
              {
                at: completedAt,
                level: "info",
                message: `Completed HTTP run ${runId}`
              },
              ...toArray(latest?.data?.activityHistory)
            ].slice(0, 40)
          }
        },
        origin: "http-runtime"
      });

      this.publish(this.events.RUNTIME_AGENT_RUN_COMPLETED, {
        nodeId,
        runId,
        status: "completed",
        confidence,
        output,
        mode: "http"
      });
      this.publish(this.events.RUNTIME_RUN_HISTORY_APPENDED, {
        nodeId,
        nodeLabel: node.label,
        runId,
        status: "completed",
        summary: output.summary ?? payload?.summary ?? "Completed via HTTP runtime",
        confidence,
        output,
        at: completedAt,
        mode: "http"
      });

      return {
        ok: true,
        nodeId,
        runId,
        status: "completed",
        confidence,
        output,
        mode: "http"
      };
    } catch (error) {
      const message = asMessage(error);
      const failedAt = new Date().toISOString();
      const latest = this.store.getNode(nodeId);

      this.publish(EVENTS.GRAPH_NODE_UPDATE_REQUESTED, {
        nodeId,
        patch: {
          data: {
            ...(latest?.data ?? {}),
            status: "failed",
            lastRunAt: failedAt,
            lastRunSummary: message,
            runHistory: [
              {
                runId,
                status: "failed",
                summary: message,
                confidence: 0.2,
                at: failedAt
              },
              ...toArray(latest?.data?.runHistory)
            ].slice(0, 25),
            activityHistory: [
              {
                at: failedAt,
                level: "error",
                message: `HTTP run failed ${runId}: ${message}`
              },
              ...toArray(latest?.data?.activityHistory)
            ].slice(0, 40)
          }
        },
        origin: "http-runtime"
      });

      this.publish(this.events.RUNTIME_AGENT_RUN_FAILED, {
        nodeId,
        runId,
        reason: message,
        mode: "http"
      });
      this.publish(this.events.RUNTIME_RUN_HISTORY_APPENDED, {
        nodeId,
        nodeLabel: node.label,
        runId,
        status: "failed",
        summary: message,
        confidence: 0.2,
        output: { type: "runtime_error", message },
        at: failedAt,
        mode: "http"
      });
      this.publish(this.events.RUNTIME_ERROR_APPENDED, {
        nodeId,
        nodeLabel: node.label,
        runId,
        message,
        source: "http-runtime",
        at: failedAt
      });

      return { ok: false, nodeId, runId, error: message, mode: "http" };
    }
  }

  async runSubtree(nodeId, context = {}) {
    const plan = buildExecutionPlan(this.store.getDocument(), { rootNodeId: nodeId });
    const nodeIds = plan.executionOrder.filter((entry) => plan.nodes?.[entry]?.runnable);

    let completed = 0;
    let failed = 0;

    for (const id of nodeIds) {
      const result = await this.runNode(id, context);
      if (result.ok) completed += 1;
      else failed += 1;
    }

    return { ok: failed === 0, completed, failed, nodeIds };
  }

  async runAll(context = {}) {
    const plan = buildExecutionPlan(this.store.getDocument());
    const nodeIds = plan.executionOrder.filter((entry) => plan.nodes?.[entry]?.runnable);

    let completed = 0;
    let failed = 0;

    for (const id of nodeIds) {
      const result = await this.runNode(id, context);
      if (result.ok) completed += 1;
      else failed += 1;
    }

    return { ok: failed === 0, completed, failed, total: nodeIds.length };
  }

  #resolveNodeOutputValue(node) {
    const spec = getNodeTypeSpec(node?.type);
    if (!node) return null;
    if (spec?.outputField) return node.data?.[spec.outputField] ?? null;
    return node.data?.lastOutput ?? null;
  }

  #collectInputsByPort(nodeId) {
    const document = this.store.getDocument();
    const node = this.store.getNode(nodeId);
    if (!node || !document) return {};

    const inputsByPort = {};
    for (const edge of toArray(document.edges)) {
      if (!edgeAffectsDataFlow(edge.type)) continue;
      const sourceNode = this.store.getNode(edge.source);
      const targetNode = this.store.getNode(edge.target);
      if (!sourceNode || !targetNode) continue;

      const endpoints = getEdgeContractEndpoints(edge, sourceNode, targetNode);
      if (endpoints.consumerNode?.id !== nodeId || !endpoints.providerNode) continue;
      const payload = this.#resolveNodeOutputValue(endpoints.providerNode);
      if (payload == null) continue;

      const contractPortId = asText(edge?.metadata?.contract?.targetPort);
      const fallbackPortId = asText(endpoints.consumerPorts?.[0]?.id, "input");
      const targetPortId = contractPortId || fallbackPortId;
      if (!inputsByPort[targetPortId]) {
        inputsByPort[targetPortId] = payload;
      } else if (Array.isArray(inputsByPort[targetPortId])) {
        inputsByPort[targetPortId].push(payload);
      } else {
        inputsByPort[targetPortId] = [inputsByPort[targetPortId], payload];
      }
    }

    return inputsByPort;
  }

  #mapPayloadFromInputs(payloadInput, mappings = []) {
    const source = toPlainObject(payloadInput);
    const normalizedMappings = normalizeMappings(mappings);
    if (!normalizedMappings.length) return source;

    const mapped = {};
    normalizedMappings.forEach((entry) => {
      const sourceValue = getByPath(source, entry.from);
      if (sourceValue === undefined) return;
      const targetPath = entry.to.replace(/^[^.]+\./, "");
      setByPath(mapped, targetPath, sourceValue);
    });
    return mapped;
  }

  #extractEntityId(inputsByPort = {}) {
    const raw = inputsByPort.entityId;
    if (typeof raw === "string" || typeof raw === "number") return String(raw);
    if (Array.isArray(raw) && raw.length) {
      const first = raw[0];
      if (typeof first === "string" || typeof first === "number") return String(first);
      if (toPlainObject(first).id) return String(first.id);
      if (toPlainObject(first).entityId) return String(first.entityId);
    }
    if (toPlainObject(raw).id) return String(raw.id);
    if (toPlainObject(raw).entityId) return String(raw.entityId);
    return "";
  }

  async #executeU2osNode(node, nodePlan) {
    const inputsByPort = this.#collectInputsByPort(node.id);
    const payloadInput = inputsByPort.payload ?? inputsByPort.command_input ?? inputsByPort.input ?? {};

    if (node.type === NODE_TYPES.U2OS_MUTATE) {
      const operation = asText(node.data?.operation, "create").toLowerCase();
      const entity = asText(node.data?.entity, "reservation").toLowerCase();
      const entityId = this.#extractEntityId(inputsByPort);
      if (operationNeedsEntityId(operation) && !entityId) {
        throw new Error(`U2OS ${operation} requires entityId input`);
      }

      const mappedPayload = this.#mapPayloadFromInputs(payloadInput, node.data?.mapInputs);
      const mutation = await bridgeClient.mutateU2osEntity({
        entity,
        operation,
        entityId,
        payload: mappedPayload
      });

      return {
        summary: `${node.label} ${operation} completed for ${entity}.`,
        confidence: 0.86,
        output: {
          type: "u2os_mutation_result",
          summary: `${node.label} ${operation} completed for ${entity}.`,
          result: mutation.result ?? null,
          entityId: mutation.entityId ?? entityId,
          status: mutation.status ?? { ok: true, message: `${operation} succeeded`, entity, operation },
          planner: {
            ready: Boolean(nodePlan?.ready),
            executionOrderIndex: nodePlan?.executionOrderIndex ?? -1
          },
          generatedAt: new Date().toISOString()
        }
      };
    }

    if (node.type === NODE_TYPES.U2OS_EMIT) {
      const eventName = asText(node.data?.eventName);
      if (!eventName) throw new Error("U2OS emit requires eventName");
      const mappedPayload = this.#mapPayloadFromInputs(payloadInput, node.data?.payloadMapping);
      const confirmation = await bridgeClient.emitU2osEvent(eventName, mappedPayload);
      return {
        summary: `${node.label} emitted ${eventName}.`,
        confidence: 0.9,
        output: {
          type: "u2os_emit_confirmation",
          summary: `${node.label} emitted ${eventName}.`,
          confirmation,
          planner: {
            ready: Boolean(nodePlan?.ready),
            executionOrderIndex: nodePlan?.executionOrderIndex ?? -1
          },
          generatedAt: new Date().toISOString()
        }
      };
    }

    throw new Error(`Unsupported U2OS node type: ${node.type}`);
  }

  /**
   * POST to the edge proxy (edge/llm-proxy.mjs or any compatible endpoint).
   *
   * Request body: { provider, model, messages, temperature, maxTokens }
   * Response:     { ok, text, summary, model, provider, generatedAt }
   */
  async #runNodeViaHttp(requestPayload, abortSignal, options = {}) {
    const { node, nodePlan, context } = requestPayload;
    const providerSettings = toPlainObject(context?.providerSettings);

    // ── LLM call parameters ──────────────────────────────────────────────────
    const provider = asText(
      providerSettings?.provider || node?.data?.provider,
      "openai"
    ).toLowerCase();

    const model = asText(providerSettings?.model || node?.data?.model);

    const rawTemp = providerSettings?.temperature ?? node?.data?.temperature;
    const temperature = Number.isFinite(Number(rawTemp)) ? Number(rawTemp) : 0.3;

    const rawMax = providerSettings?.maxTokens ?? node?.data?.maxTokens;
    const maxTokens = Number.isFinite(Number(rawMax))
      ? Math.max(64, Math.min(8192, Number(rawMax)))
      : 800;

    // Client-side API key: forwarded as `apiKey` so the proxy can use it
    // instead of its server-side env var (useful for dev / BYOK setups).
    const apiKey = asText(providerSettings?.apiKey);

    // ── Build messages array ─────────────────────────────────────────────────
    const inputsByPort = this.#collectInputsByPort(node.id);
    const inputEntries = Object.entries(inputsByPort);
    const inputContext = inputEntries.length
      ? JSON.stringify(
          inputEntries.length === 1 ? inputEntries[0][1] : inputsByPort,
          null,
          2
        )
      : null;

    const systemPrompt = asText(
      node?.data?.systemPrompt || node?.data?.instructions
    );
    const userPrompt = asText(
      node?.data?.prompt || node?.data?.userPrompt || node?.data?.query
    );

    const messages = [];
    if (systemPrompt) {
      messages.push({ role: "system", content: systemPrompt });
    }

    let userContent = userPrompt;
    if (inputContext) {
      userContent = userContent
        ? `${userContent}\n\nInput context:\n${inputContext}`
        : `Input context:\n${inputContext}`;
    }
    if (!userContent) {
      userContent = `Run node: ${node?.label ?? node?.id}`;
    }
    messages.push({ role: "user", content: userContent });

    // ── HTTP request ─────────────────────────────────────────────────────────
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json"
    };
    const proxyToken = asText(options?.proxyToken);
    if (proxyToken) {
      headers.Authorization = `Bearer ${proxyToken}`;
    }

    const body = { provider, messages, temperature, maxTokens };
    if (model)  body.model  = model;
    if (apiKey) body.apiKey = apiKey;

    publish(EVENTS.RUNTIME_TRACE_APPENDED, {
      kind: "http_request_sent",
      at: new Date().toISOString(),
      nodeId: node.id,
      runId: requestPayload.runId,
      mode: "http",
      detail: { provider, model: model || "(default)", endpoint: this.#endpoint }
    });

    const response = await fetch(this.#endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: abortSignal
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      throw new Error(`Proxy error ${response.status}: ${errText}`);
    }

    const result = await response.json();
    if (!result.ok) {
      throw new Error(result?.error?.message ?? "Edge proxy returned an error");
    }

    const text = String(result.text ?? "").trim();
    const summary = result.summary ?? (compactText(text, 280) || "Provider response");

    return {
      summary,
      confidence: 0.8,
      output: {
        type: "provider_response",
        provider: result.provider ?? provider,
        model: result.model ?? model,
        text,
        summary,
        planner: {
          ready: Boolean(nodePlan?.ready),
          executionOrderIndex: nodePlan?.executionOrderIndex ?? -1
        },
        generatedAt: result.generatedAt ?? new Date().toISOString()
      }
    };
  }
}
