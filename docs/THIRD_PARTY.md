# 第三方参考与许可

蒙版修边算法参考并移植自 [Compositor v1.4.5](https://github.com/robbietilton/Compositor/tree/v1.4.5)：`SubjectRemoval.swift` 和 `GuidedMatte.swift`，原作者 Wonder Assembly LLC，MIT 许可，全文保留在 [licenses/Compositor-MIT.txt](licenses/Compositor-MIT.txt)。

`backend/matting.py` 将引导滤波、蒙版对比度与边缘偏移移植为 Python / NumPy / OpenCV，并加入有重叠的分块处理。未使用苹果 Vision、SwiftUI 或 Core Image。

实时导出预览的 200 ms 延迟更新、原始蒙版与编辑分离、撤销预算、取色与设置记忆参考该项目的设计，本工具前端实现使用 JavaScript。

AI 使用 rembg 和 ONNX Runtime，其包与模型遵循各自的许可。
