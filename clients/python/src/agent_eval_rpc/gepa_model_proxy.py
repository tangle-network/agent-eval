"""Build and account for the official GEPA reflection model."""

from __future__ import annotations

import copy
import math
import threading
from dataclasses import dataclass, field
from typing import Any

import httpx

# Set by agent-eval's model proxy on a request it refused for its request or
# cost limit (EXTERNAL_OPTIMIZER_REFUSAL_HEADER in the TypeScript proxy). The
# value is a fixed ASCII refusal kind while the reason text stays in the JSON
# body, so the refusal is counted by the header's presence, never its value.
REFUSAL_HEADER = "x-agent-eval-refusal"


@dataclass
class _ProxyUsage:
    models: list[Any] = field(default_factory=list)
    clients: list[httpx.Client] = field(default_factory=list)
    request_attempts: int = 0
    successful_completions: int = 0
    refused_attempts: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock)

    def observe_request(self, _request: httpx.Request) -> None:
        with self.lock:
            self.request_attempts += 1

    def observe_response(self, response: httpx.Response) -> None:
        refused = REFUSAL_HEADER in response.headers
        if response.is_success or refused:
            with self.lock:
                if response.is_success:
                    self.successful_completions += 1
                else:
                    self.refused_attempts += 1

    def model_calls(self) -> tuple[int, int]:
        """Calls that failed, without those refused for the budget, and calls that were answered."""
        with self.lock:
            answered = self.successful_completions
            return self.request_attempts - answered - self.refused_attempts, answered

    def register(self, model: Any, client: httpx.Client) -> None:
        with self.lock:
            self.models.append(model)
            self.clients.append(client)

    def snapshot(self) -> dict[str, int | float]:
        with self.lock:
            models = list(self.models)
            request_attempts = self.request_attempts
            successful_completions = self.successful_completions
            refused_attempts = self.refused_attempts
        input_tokens = sum(int(model.total_tokens_in) for model in models)
        output_tokens = sum(int(model.total_tokens_out) for model in models)
        return {
            "inputTokens": input_tokens,
            "outputTokens": output_tokens,
            "totalTokens": input_tokens + output_tokens,
            "calls": successful_completions,
            "requestAttempts": request_attempts,
            "refusedAttempts": refused_attempts,
            "costUsd": sum(float(model.total_cost) for model in models),
        }

    def close(self) -> None:
        with self.lock:
            clients = list(self.clients)
            self.clients.clear()
        for client in clients:
            client.close()


class ProxyBudgetStopper:
    """GEPA stopper that ends the engine run once the proxy refuses a request.

    GEPA treats a failed reflection as a proposal that did not happen and keeps
    iterating, so without this it spends the rest of its evaluation budget on
    minibatches it can no longer reflect on.
    """

    def __init__(self, usage: _ProxyUsage) -> None:
        self.usage = usage

    def __call__(self, _gepa_state: Any) -> bool:
        with self.usage.lock:
            return self.usage.refused_attempts > 0


def _official_reflection_model(
    *,
    config: dict[str, Any],
    options: dict[str, Any],
    shared_usage: _ProxyUsage,
) -> Any:
    from gepa.lm import LM
    from openai import OpenAI

    budget = config["budget"]
    request_options = _validated_reflection_options(options, budget)
    # Without rates (a subscription lane) GEPA's own tally reads $0; agent-eval's
    # ledger still meters every call from its receipt.
    pricing = budget.get("pricing") or {"inputUsdPerMillion": 0, "outputUsdPerMillion": 0}
    request_options["input_cost_per_token"] = pricing["inputUsdPerMillion"] / 1_000_000
    request_options["output_cost_per_token"] = pricing["outputUsdPerMillion"] / 1_000_000
    request_timeout = budget.get("requestTimeoutMs", 300_000) / 1000
    http_client = httpx.Client(
        event_hooks={
            "request": [shared_usage.observe_request],
            "response": [shared_usage.observe_response],
        },
        timeout=request_timeout,
    )
    try:
        openai_client = OpenAI(
            api_key=config["apiKey"],
            base_url=config["baseUrl"],
            http_client=http_client,
            max_retries=0,
            timeout=request_timeout,
        )
        request_options.update(
            {
                "api_base": config["baseUrl"],
                "api_key": config["apiKey"],
                "client": openai_client,
            }
        )
        model = LM(f"openai/{config['model']}", **request_options)
    except BaseException:
        http_client.close()
        raise
    shared_usage.register(model, http_client)
    return model


def _validated_reflection_options(
    options: dict[str, Any],
    budget: dict[str, Any],
) -> dict[str, Any]:
    request_options = copy.deepcopy(options)
    reserved_options = {
        "api_base",
        "api_key",
        "api_url",
        "base_url",
        "client",
        "endpoint",
        "input_cost_per_token",
        "messages",
        "model",
        "output_cost_per_token",
        "stream",
    }
    if reserved_options.intersection(request_options):
        raise ValueError("GEPA proxied reflection transport settings belong in modelProxy")

    output_limits = [
        request_options[key]
        for key in ("max_tokens", "max_completion_tokens", "max_output_tokens")
        if key in request_options
    ]
    if any(
        isinstance(limit, bool)
        or not isinstance(limit, int)
        or limit <= 0
        or limit > budget["maxOutputTokensPerRequest"]
        for limit in output_limits
    ):
        raise ValueError(
            "GEPA proxied reflection max tokens must be positive integers "
            "within modelProxy.budget.maxOutputTokensPerRequest"
        )
    request_options.setdefault(
        "max_tokens",
        max(output_limits, default=budget["maxOutputTokensPerRequest"]),
    )

    request_timeout = budget.get("requestTimeoutMs", 300_000) / 1000
    for key in ("timeout", "request_timeout"):
        configured_timeout = request_options.get(key)
        if configured_timeout is not None and (
            isinstance(configured_timeout, bool)
            or not isinstance(configured_timeout, (int, float))
            or not math.isfinite(configured_timeout)
            or configured_timeout <= 0
            or configured_timeout > request_timeout
        ):
            raise ValueError(
                f"GEPA reflection_lm_kwargs.{key} must be positive and no greater "
                "than modelProxy.budget.requestTimeoutMs"
            )
    request_options.setdefault("timeout", request_timeout)
    return request_options
