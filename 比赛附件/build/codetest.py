import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from reportlab.lib.pagesizes import A4
from reportlab.platypus import SimpleDocTemplate
import pdfkit as pk
pk.register_fonts()
lines = [
 'int main(void)',
 '{',
 '    HAL_Init();',
 '    if (!clock_init()) for (;;) {}',
 '    panel_init();',
 '    Board_Print("[A3 r1] TF / S1 / LCD\r\n");',
 '    Station_Init();',
 '    for (;;) Station_Poll();',
 '}',
 '/* 中文注释测试：采样周期 30 s，队列容量 64 */',
]
doc = SimpleDocTemplate('codetest.pdf', pagesize=A4, leftMargin=56, rightMargin=56, topMargin=60, bottomMargin=50)
doc.build(pk.code_block(lines))
print('ok')
