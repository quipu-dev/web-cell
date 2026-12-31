/** Static markup for the files page; the controller binds behavior. */
export function filesPageMarkup() {
  return `
    <div id="files-page" class="page-inner files-page">
      <h1 class="sr-only">文件</h1>
      <div class="files-layout">
        <section class="file-main" aria-label="文件">
          <div class="file-top">
            <nav id="file-breadcrumb" class="file-path" aria-label="当前位置"></nav>
            <button id="file-select-mode" class="button button-quiet file-select-mode" type="button" aria-pressed="false" hidden>选择</button>
          </div>
          <div id="file-progress" class="file-progress" role="status" aria-live="polite" hidden>
            <span id="file-progress-text"></span>
            <progress id="file-progress-bar"></progress>
            <button id="file-progress-cancel" class="button button-quiet" type="button" hidden>取消</button>
          </div>
          <div id="file-message" class="file-message" role="status" aria-live="polite" hidden></div>
          <div id="file-listing" class="file-listing" hidden>
            <div class="file-toolbar" role="toolbar" aria-label="当前目录操作">
              <button id="file-new-folder" class="button button-quiet" type="button">新建文件夹</button>
              <button id="file-new" class="button button-quiet" type="button">新建文件</button>
              <button id="file-upload" class="button button-quiet" type="button">上传</button>
              <button id="file-upload-folder" class="button button-quiet" type="button">上传文件夹</button>
              <button id="file-paste" class="button button-quiet" type="button" hidden>粘贴</button>
              <button id="file-refresh" class="button button-quiet" type="button">刷新</button>
              <label class="file-sort-label" for="file-sort">排序
                <select id="file-sort">
                  <option value="name">名称</option>
                  <option value="size">大小</option>
                  <option value="mtime">修改时间</option>
                </select>
              </label>
              <input id="file-upload-input" type="file" multiple hidden>
              <input id="file-upload-folder-input" type="file" webkitdirectory multiple hidden>
            </div>
            <div id="file-selection-bar" class="file-selection-bar" hidden>
              <span id="file-selection-count" class="file-selection-count"></span>
              <button id="file-selection-open" class="button button-quiet" type="button">打开</button>
              <button id="file-selection-rename" class="button button-quiet" type="button">重命名</button>
              <button id="file-selection-download" class="button button-quiet" type="button">下载</button>
              <button id="file-selection-cut" class="button button-quiet" type="button">剪切</button>
              <button id="file-selection-delete" class="button button-quiet file-selection-delete" type="button">删除</button>
              <button id="file-selection-clear" class="button button-quiet" type="button">清空</button>
            </div>
            <div id="file-list-wrap" class="file-list-wrap">
              <table class="file-table">
                <thead>
                  <tr>
                    <th class="file-col-check" scope="col"><input id="file-select-all" type="checkbox" aria-label="选择全部"></th>
                    <th scope="col">名称</th>
                    <th scope="col" class="file-col-size">大小</th>
                    <th scope="col" class="file-col-time">修改时间</th>
                    <th class="file-col-menu" scope="col"><span class="sr-only">操作</span></th>
                  </tr>
                </thead>
                <tbody id="file-list"></tbody>
              </table>
              <div id="file-loading" class="editor-empty" hidden>正在读取目录…</div>
              <div id="file-empty" class="editor-empty" hidden><p>这个文件夹是空的。</p></div>
            </div>
          </div>
          <div id="file-view" class="file-view" hidden>
            <div class="file-view-bar">
              <button id="file-back" class="button button-quiet" type="button">返回目录</button>
              <div class="file-view-heading">
                <h2 id="file-title" class="file-title"></h2>
                <div id="file-meta" class="file-meta"></div>
              </div>
              <div class="editor-actions">
                <span id="file-state" class="file-state" role="status"></span>
                <button id="file-save" class="button" type="button" disabled>保存</button>
                <button id="file-download" class="button button-quiet" type="button">下载</button>
                <button id="file-rename" class="button button-quiet" type="button">重命名</button>
                <button id="file-delete" class="button button-quiet" type="button">删除</button>
              </div>
            </div>
            <div id="file-hint" class="file-hint" hidden></div>
            <div id="file-info" class="file-info" hidden></div>
            <textarea id="file-editor" spellcheck="false" aria-label="文件内容" hidden></textarea>
          </div>
          <div id="file-missing" class="file-missing editor-empty" hidden></div>
        </section>
      </div>
      <div id="file-row-menu" class="menu-panel file-row-menu" role="menu" hidden></div>
    </div>
  `;
}
