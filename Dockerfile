FROM node:22-slim AS frontend-build
WORKDIR /app
COPY package.json build.mjs ./
COPY web ./web
RUN node build.mjs

FROM python:3.12-slim
WORKDIR /app
COPY scoring_engine.py backtest_engine.py broker_adapters.py nse_live_server.py app_server.py requirements.txt .env.example ./
COPY --from=frontend-build /app/dist ./dist
EXPOSE 8850
CMD ["python3", "app_server.py", "--host", "0.0.0.0", "--port", "8850"]
