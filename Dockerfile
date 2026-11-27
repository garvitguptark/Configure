# One image for every pipeline stage; the STAGE environment variable picks which one runs.
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY pipeline ./pipeline
ENV PYTHONUNBUFFERED=1
RUN useradd --create-home app
USER app
CMD ["python", "-m", "pipeline.main"]
