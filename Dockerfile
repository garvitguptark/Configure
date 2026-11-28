# One image for every pipeline stage; the STAGE environment variable picks which one runs.
FROM python:3.12-slim
WORKDIR /app
# The Kafka client's wheel is in vendor/, so the build needs no network access to PyPI.
COPY vendor ./vendor
RUN pip install --no-cache-dir --no-index --find-links vendor confluent-kafka==2.16.2 && rm -rf vendor
COPY pipeline ./pipeline
COPY dashboard ./dashboard
ENV PYTHONUNBUFFERED=1
RUN useradd --create-home app
USER app
CMD ["python", "-m", "pipeline.main"]
