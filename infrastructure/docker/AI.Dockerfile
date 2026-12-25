FROM python:3.13-slim
COPY --from=ghcr.io/astral-sh/uv:0.11.16 /uv /usr/local/bin/uv
WORKDIR /app
COPY apps/ai-service/pyproject.toml apps/ai-service/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY apps/ai-service/main.py apps/ai-service/budget.py apps/ai-service/commentary.py apps/ai-service/providers.py apps/ai-service/smoke_test.py apps/ai-service/commentary_examples.json ./
RUN mkdir /data && chown 65534 /data
ENV AI_LEDGER=/data/usage.sqlite3
USER 65534
CMD ["/app/.venv/bin/uvicorn","main:app","--host","0.0.0.0","--port","8100","--no-access-log","--workers","1"]
