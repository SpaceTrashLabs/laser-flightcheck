"""Turns u2netp.onnx into model/u2netp.js, the weights background.js loads.

The weights are written in the order the layers run, each layer's weights then its
bias, as half-precision floats in base64. A script file is used instead of a binary one
so the page also works when it is opened straight from a folder.

    pip install onnx numpy
    python tools/export-model.py u2netp.onnx model/u2netp.js
"""
import base64
import sys

import numpy as np
import onnx
from onnx import numpy_helper

source, target = sys.argv[1:3]
graph = onnx.load(source).graph
weights = {item.name: numpy_helper.to_array(item) for item in graph.initializer}
layers = [node for node in graph.node if node.op_type == "Conv"]
flat = np.concatenate([weights[name].ravel() for node in layers for name in node.input[1:3]])

with open(target, "w", newline="\n") as out:
    out.write("/* U-2-Net (small version) by Xuebin Qin and others, Apache License 2.0, see LICENSE in this\n")
    out.write("   folder. Changed here: weights rounded to half precision and repacked by tools/export-model.py. */\n")
    out.write(f"var BACKGROUND_MODEL = '{base64.b64encode(flat.astype('<f2').tobytes()).decode()}';\n")
print(len(layers), "layers,", flat.size, "weights")
