import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from reportlab.lib.pagesizes import A4
from reportlab.platypus import SimpleDocTemplate, Spacer
import pdfkit as pk
import fw_fig as ff

pk.register_fonts()
doc = SimpleDocTemplate('figtest2.pdf', pagesize=A4, leftMargin=56, rightMargin=56, topMargin=60, bottomMargin=50)
story = [ff.layer_diagram(), Spacer(1, 16), ff.mainloop_diagram(), Spacer(1, 16), ff.dataflow_diagram()]
doc.build(story)
print('ok')
