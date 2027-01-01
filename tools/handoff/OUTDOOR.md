# Mac outdoor perception

Flight Test requests the spatial mode of the local vision endpoint. Camera images stay in memory. The inference process is separate from Ollama and exits on relay shutdown. This is advisory only. The estimated value is median optical depth of the interior pixels of a semantic region. It is neither the distance to its closest point nor a horizontal GPS range. Touching objects can merge. Low light, unusual lenses, airborne views and indoor scenes can produce misleading results. No metric output is used for clearance.

## Reinstalling offline

Keep the following files in ~/Library/Application Support/F450 alongside outdoor.py and spatial_service.py. The normal Mac installer preserves them. For a new installation use Python 3.11 with numpy, opencv-python and onnxruntime. Save the absolute path to that interpreter in vision-python. The worker runs with -E -P.

* [semantic.onnx](https://huggingface.co/Xenova/segformer-b0-finetuned-ade-512-512/resolve/main/onnx/model.onnx) SHA256 3e5c18a4be395f16646438d54c42377ddc202edfa33d5eced0c9506de75c44c2
* [outdoor.onnx](https://huggingface.co/k-okada/depth-anything-v2-metric-small-onnx/resolve/main/depth_anything_v2_metric_vkitti_vits_518.onnx) SHA256 9256c8f08614c46c848e1b564d58e90cff09d04bfd572e0fe187a4fafd750a5c

Verify checksums before use. Review the [SegFormer license](https://huggingface.co/nvidia/segformer-b0-finetuned-ade-512-512) before redistribution or commercial use. The [outdoor depth conversion](https://huggingface.co/k-okada/depth-anything-v2-metric-small-onnx) lists Apache 2.0. Model weights are separate from the repository.

## Validation

Run python3 -m unittest test_outdoor in this directory. A bench check should compare the displayed estimates for stationary outdoor objects with independently measured distances at different ranges and camera angles. Record missing detections and merged objects as well as errors. No calibration target is required.
