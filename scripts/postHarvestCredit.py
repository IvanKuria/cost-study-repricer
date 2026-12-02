# Lists the studies whose text says post-harvest operations are discounted back to the last harvest month with a
# negative interest charge, with page and sentence. Usage: python scripts/postHarvestCredit.py <pdf dir> src/lib/postHarvestCredit.json (needs pypdf)
import sys,glob,os,json,re
from pypdf import PdfReader
out={}
for p in sorted(glob.glob(sys.argv[1]+'/*.pdf')):
    sid=os.path.basename(p)[:-4]
    try: pages=PdfReader(p).pages
    except Exception: continue
    for i,pg in enumerate(pages):
        try: t=re.sub(r'\s+',' ',pg.extract_text() or '')
        except Exception: continue
        m=re.search(r'[^.]{0,240}negative interest[^.]{0,240}\.',t,re.I)
        if m: out[sid]={'page':i+1,'quote':m.group(0).strip()}; break
json.dump(out,open(sys.argv[2],'w'),indent=1,sort_keys=True)
print(len(out))
