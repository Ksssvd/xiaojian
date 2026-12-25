// 给网页暴露最少的桌面能力：取拖入文件的本机路径、在访达里显示导出文件、用系统浏览器打开链接
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('xiaojian', {
  isApp: true,
  pathForFile: (file) => webUtils.getPathForFile(file),
  reveal: (p) => ipcRenderer.invoke('reveal', p),
  // 没确认存好的文字稿修改，在应用数据文件夹里另记一份；keepUnsaved 返回有没有写成，text 为 null 表示存好了、可以划掉
  keepUnsaved: (id, text) => ipcRenderer.invoke('keep-unsaved', id, text),
  setAsideUnsaved: (id, text) => ipcRenderer.invoke('set-aside-unsaved', id, text), // 读不出来或对不上的：挪到旁边留着
  unsavedAll: () => ipcRenderer.sendSync('unsaved-all'),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
});
