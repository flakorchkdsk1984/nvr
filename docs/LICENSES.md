# Licencias de Modelos y Librerías de IA

Este documento registra la versión exacta, origen, hash de verificación y licencia de los modelos y dependencias incorporados en `ai-engine`.

## 1. Modelo de Visión por Computador

| Componente | Versión | Origen | SHA-256 | Licencia | Notas |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **YOLOX-Tiny ONNX** (`yolox_tiny.onnx`) | `0.1.1rc0` | `Megvii-BaseDetection/YOLOX` (GitHub Releases) | `427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7` | **Apache-2.0** | Licencia permisiva comercialmente; reemplaza modelos Ultralytics (AGPL-3.0). |

## 2. Dependencias Python (`ai-engine/requirements.txt`)

| Paquete | Versión fijada | Licencia | Uso |
| :--- | :--- | :--- | :--- |
| `onnxruntime` | `1.23.2` | MIT | Inferencia ONNX en CPU (`CPUExecutionProvider`) |
| `opencv-python-headless` | `4.11.0.86` | Apache-2.0 | Decodificación JPEG, letterbox, NMS y dibujado de bounding boxes |
| `numpy` | `1.26.4` | BSD-3-Clause | Manipulación tensorial |
| `fastapi` | `0.115.12` | MIT | API REST interna |
| `uvicorn[standard]` | `0.34.0` | BSD-3-Clause | Servidor ASGI |
| `pydantic` | `2.10.6` | MIT | Validación de esquemas y configuración |
| `python-multipart` | `0.0.20` | Apache-2.0 | Recepción de frames `multipart/form-data` |
| `psutil` | `6.1.1` | BSD-3-Clause | Métricas de CPU y RAM en `/health` |

## 3. Modelos Evaluados y Descartados en Benchmark (Bloque 1)

| Modelo | Licencia | Motivo de descarte |
| :--- | :--- | :--- |
| Ultralytics `YOLO11n` | **AGPL-3.0** | Copyleft con cláusula de red incompatible con distribución/uso sin liberación total AGPL-3.0 o licencia Enterprise; mayor latencia CPU (126.7 ms). |
| Ultralytics `YOLO26n` | **AGPL-3.0** | Copyleft de red AGPL-3.0 y 0 detecciones en IR nocturno sobre frames reales de prueba (`>= 0.35`). |
| `D-FINE-N` (USTC) | Apache-2.0 | Latencia alta en CPU AVX2 Haswell (181.8 ms) y menor recall en escenas nocturnas/urbanas reales. |
| `YOLOX-Nano` | Apache-2.0 | Latencia excelente (30.1 ms), pero menor precisión en escenas nocturnas con baja iluminación respecto a `YOLOX-Tiny`. |
| `YOLOX-S` | Apache-2.0 | Latencia demasiado alta para CPU (329.1 ms/frame). |

## 4. Visualización Frontend (`web/frontend/package.json`)

| Paquete | Versión | Licencia | Uso y Carga |
| :--- | :--- | :--- | :--- |
| `echarts` (Apache ECharts) | `6.1.0` | **Apache-2.0** | Gráficos de serie temporal, mapa de calor, barras horizontales y donut vía imports tree-shakeables (`echarts/core`) en chunk lazy (`@defer`). |
| `zrender` | `6.1.0` | **BSD-3-Clause** | Motor Canvas 2D subyacente de Apache ECharts (dependencia transitiva). |
