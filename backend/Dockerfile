FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy

RUN pip install --no-cache-dir uv==0.13.4

WORKDIR /app/backend

COPY backend/pyproject.toml backend/uv.lock /app/backend/
RUN uv sync --locked --no-dev

COPY backend/app /app/backend/app
COPY backend/tools /app/backend/tools
COPY backend/data /app/backend/data
COPY backend/migrations /app/backend/migrations
COPY contracts /app/contracts
COPY data /app/data

RUN useradd --create-home --shell /bin/bash qoima \
    && mkdir -p /var/lib/qoima \
    && chown -R qoima:qoima /app /var/lib/qoima

USER qoima

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health').read()"

CMD ["uv", "run", "--no-sync", "python", "-m", "app.api", "--host", "0.0.0.0", "--port", "8000", "--workers", "2"]
