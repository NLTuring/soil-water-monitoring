import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from reportlab.lib.pagesizes import A4
from reportlab.platypus import SimpleDocTemplate, Spacer
import pdfkit as pk
import wiring_fig as wf

pk.register_fonts()
doc = SimpleDocTemplate('figtest.pdf', pagesize=A4, leftMargin=56, rightMargin=56, topMargin=60, bottomMargin=50)
story = [wf.system_diagram(), Spacer(1, 20), wf.power_chain_diagram()]
doc.build(story)
print('ok')
