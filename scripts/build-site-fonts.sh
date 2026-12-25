#!/bin/sh
# 改了 site/ 里的文案后重跑：只保留用到的字，字体文件才够小。需要本机装有阿里巴巴普惠体 2.0 和 Python 的 fonttools。
cd "$(dirname "$0")/../site" || exit 1
T=$(mktemp); cat index.html site.js > "$T"; printf '0123456789，。？！「」、；：' >> "$T"
python3 -m fontTools.subset ~/Library/Fonts/AlibabaPuHuiTi-2-55-Regular.ttf --text-file="$T" --flavor=woff2 --output-file=assets/pu-55.woff2 && \
python3 -m fontTools.subset ~/Library/Fonts/AlibabaPuHuiTi-2-65-Medium.otf --text-file="$T" --flavor=woff2 --output-file=assets/pu-65.woff2
R=$?; rm -f "$T"; exit $R
