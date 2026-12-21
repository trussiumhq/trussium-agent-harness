FROM node:22-slim AS ui-builder

WORKDIR /app/ui
COPY ui/package*.json ./
RUN npm ci
COPY ui/ ./
RUN npm run build

FROM python:3.12-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*

COPY pyproject.toml README.md ./
COPY src/ ./src/
COPY --from=ui-builder /app/src/trussium_agent_harness/static/ ./src/trussium_agent_harness/static/

RUN pip install --no-cache-dir . python-multipart git+https://github.com/trussiumhq/trussium-python.git

RUN groupadd --gid 10001 harness \
    && useradd --uid 10001 --gid harness --create-home --shell /bin/bash harness \
    && mkdir -p /var/lib/trussium-harness /workspace \
    && chown -R harness:harness /var/lib/trussium-harness /workspace

USER harness
WORKDIR /workspace

EXPOSE 8787

CMD ["python", "-m", "trussium_agent_harness.cli", "serve", "--host", "0.0.0.0", "--port", "8787"]
