"""TexBaked Link: liga o Substance 3D Painter ao TexBaked (CubeForge).

O que faz
---------
* Exporta as texturas do projeto aberto com a predefinição "PBR Metallic Roughness"
  (PNG 8 bits) e o modelo que o Painter usa, numa pasta temporária.
* Abre um servidor só no próprio computador (127.0.0.1) que o TexBaked lê.
  O TexBaked recebe tudo sozinho e refaz o bake.
* Envia de novo sempre que você salva o projeto (Ctrl+S) e, se quiser,
  a cada mudança nas camadas (modo "ao vivo").
* Recebe de volta a textura assada e salva na pasta que você escolher
  (por exemplo, a pasta packages/models do AssaultCube).

Instalação
----------
Copie este arquivo para a pasta de plugins do Painter:
  Windows: Documentos/Adobe/Adobe Substance 3D Painter/python/plugins/
Depois, no Painter: Python > Reload Plugins Folder e marque "texbaked_link".
Aparece o painel "TexBaked Link" (menu Window).

Teste fora do Painter (sem Painter instalado):
  python texbaked_link.py PASTA_COM_TEXTURAS_E_MODELO
"""

import json
import os
import shutil
import sys
import tempfile
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, unquote

VERSION = "1.0"
APP_URL = "https://texbaked.kayquedeleon.app/"   # troque se publicar em outro endereço
PORTS = range(47800, 47806)
ALLOWED_ORIGIN_SUFFIXES = (".kayquedeleon.app", ".workers.dev", ".pages.dev")
SETTINGS_FILE = os.path.join(os.path.expanduser("~"), ".texbaked_link.json")


# ---------------------------------------------------------------------------
# Servidor local (não depende do Painter)
# ---------------------------------------------------------------------------
class LinkState:
    def __init__(self):
        self.lock = threading.Lock()
        self.version = 0
        self.folder = None        # pasta com os arquivos da última exportação
        self.files = []           # nomes dos arquivos servidos
        self.mesh = None          # {"name", "size", "mtime"}
        self.project = ""
        self.status = "Aguardando o primeiro envio"
        self.output_dir = ""      # onde salvar o bake recebido
        self.last_saved = []
        self.app_url = APP_URL

    def publish(self, folder, files, mesh, project):
        with self.lock:
            self.folder = folder
            self.files = list(files)
            self.mesh = mesh
            self.project = project
            self.version += 1
            self.status = "Enviado ({} arquivos) às {}".format(len(files), time.strftime("%H:%M:%S"))

    def manifest(self):
        with self.lock:
            return {
                "app": "texbaked-link", "plugin": VERSION, "version": self.version,
                "project": self.project, "mesh": self.mesh,
                "textures": [f for f in self.files if not self.mesh or f != self.mesh["name"]],
                "normalFormat": "opengl",
                "canSave": bool(self.output_dir),
                "outputDir": self.output_dir,
            }


STATE = LinkState()


def origin_allowed(origin):
    if not origin:
        return True  # abrir no navegador direto, curl etc.
    try:
        u = urlparse(origin)
    except Exception:
        return False
    host = (u.hostname or "").lower()
    if host in ("localhost", "127.0.0.1", "[::1]", "::1"):
        return True
    if u.scheme != "https":
        return False
    return any(host.endswith(s) or host == s.lstrip(".") for s in ALLOWED_ORIGIN_SUFFIXES)


class Handler(BaseHTTPRequestHandler):
    server_version = "TexBakedLink/" + VERSION

    def log_message(self, fmt, *args):  # silencioso
        pass

    def _cors(self):
        origin = self.headers.get("Origin")
        if origin and origin_allowed(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            # Chrome: site público acessando a rede local
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "600")

    def _deny_if_bad_origin(self):
        if not origin_allowed(self.headers.get("Origin")):
            self.send_response(403)
            self.end_headers()
            return True
        return False

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        if self._deny_if_bad_origin():
            return
        path = urlparse(self.path).path
        if path in ("/", "/manifest"):
            return self._json(STATE.manifest())
        if path.startswith("/file/"):
            name = os.path.basename(unquote(path[len("/file/"):]))
            with STATE.lock:
                ok = name in STATE.files and STATE.folder
                full = os.path.join(STATE.folder, name) if ok else None
            if not full or not os.path.isfile(full):
                return self._json({"error": "arquivo não encontrado"}, 404)
            size = os.path.getsize(full)
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(size))
            self.end_headers()
            with open(full, "rb") as f:
                shutil.copyfileobj(f, self.wfile, 1 << 20)
            return
        self._json({"error": "rota desconhecida"}, 404)

    def do_POST(self):
        if self._deny_if_bad_origin():
            return
        u = urlparse(self.path)
        if u.path != "/baked":
            return self._json({"error": "rota desconhecida"}, 404)
        name = os.path.basename(parse_qs(u.query).get("name", ["textura_baked.png"])[0])
        if not name.lower().endswith((".png", ".jpg", ".jpeg")):
            return self._json({"error": "só PNG ou JPG"}, 400)
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 200 * 1024 * 1024:
            return self._json({"error": "tamanho inválido"}, 400)
        data = self.rfile.read(length)
        out = STATE.output_dir
        if not out:
            return self._json({"error": "Escolha a pasta de saída no painel TexBaked Link do Painter."}, 409)
        os.makedirs(out, exist_ok=True)
        full = os.path.join(out, name)
        tmp = full + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, full)
        with STATE.lock:
            STATE.last_saved.append(full)
            STATE.status = "Bake salvo: " + name
        return self._json({"ok": True, "path": full})


SERVER = {"httpd": None, "port": None}


def start_server():
    if SERVER["httpd"]:
        return SERVER["port"]
    last = None
    for port in PORTS:
        try:
            httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
            httpd.daemon_threads = True
            threading.Thread(target=httpd.serve_forever, name="texbaked-link", daemon=True).start()
            SERVER["httpd"], SERVER["port"] = httpd, port
            return port
        except OSError as e:
            last = e
    raise RuntimeError("Nenhuma porta livre entre 47800 e 47805: {}".format(last))


def stop_server():
    httpd = SERVER["httpd"]
    if httpd:
        httpd.shutdown()
        httpd.server_close()
    SERVER["httpd"], SERVER["port"] = None, None


def app_link_url():
    sep = "&" if "?" in STATE.app_url else "?"
    return "{}{}link={}".format(STATE.app_url, sep, SERVER["port"] or PORTS[0])


def load_settings():
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_settings(d):
    try:
        with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
            json.dump(d, f, indent=2)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Parte do Painter
# ---------------------------------------------------------------------------
try:
    import substance_painter.event as sp_event
    import substance_painter.export as sp_export
    import substance_painter.project as sp_project
    import substance_painter.resource as sp_resource
    import substance_painter.textureset as sp_textureset
    import substance_painter.ui as sp_ui
    import substance_painter.logging as sp_log
    IN_PAINTER = True
except ImportError:
    IN_PAINTER = False

if IN_PAINTER:
    try:
        from PySide6 import QtCore, QtWidgets, QtGui
    except ImportError:
        from PySide2 import QtCore, QtWidgets, QtGui


def _log(msg):
    if IN_PAINTER:
        sp_log.info("[TexBaked] " + msg)
    else:
        print("[TexBaked] " + msg)


EXPORT_ROOT = os.path.join(tempfile.gettempdir(), "texbaked_link")
PRESET_NAMES = ("PBR Metallic Roughness", "PBR Metallic Roughness (Starter)", "PBR MetalRough")


def export_from_painter():
    """Exporta texturas + modelo do projeto aberto e publica no servidor."""
    if not sp_project.is_open():
        raise RuntimeError("Abra um projeto no Painter primeiro.")
    STATE.status = "Exportando…"
    out = os.path.join(EXPORT_ROOT, "v{}".format(int(time.time() * 1000)))
    os.makedirs(out, exist_ok=True)
    sets = [ts.name() for ts in sp_textureset.all_texture_sets()]
    params = {"fileFormat": "png", "bitDepth": "8", "dithering": True, "paddingAlgorithm": "infinite"}
    result, last_err = None, None
    for preset_name in PRESET_NAMES:
        preset = sp_resource.ResourceID(context="starter_assets", name=preset_name)
        config = {
            "exportShaderParams": False,
            "exportPath": out,
            "defaultExportPreset": preset.url(),
            "exportList": [{"rootPath": s} for s in sets],
            "exportParameters": [{"parameters": params}],
        }
        try:
            result = sp_export.export_project_textures(config)
            if result.status == sp_export.ExportStatus.Success:
                break
            last_err = getattr(result, "message", str(result.status))
        except Exception as e:  # predefinição com outro nome nesta versão
            last_err = str(e)
            result = None
    if result is None or result.status != sp_export.ExportStatus.Success:
        raise RuntimeError("Falha ao exportar: {}".format(last_err))

    files = []
    for paths in result.textures.values():
        for p in paths:
            if os.path.isfile(p):
                name = os.path.basename(p)
                if os.path.dirname(os.path.abspath(p)) != os.path.abspath(out):
                    shutil.copy2(p, os.path.join(out, name))
                files.append(name)

    mesh = None
    try:
        mpath = sp_project.last_imported_mesh_path()
    except Exception:
        mpath = None
    if mpath and os.path.isfile(mpath):
        name = os.path.basename(mpath)
        shutil.copy2(mpath, os.path.join(out, name))
        st = os.stat(mpath)
        mesh = {"name": name, "size": st.st_size, "mtime": int(st.st_mtime)}
        files.append(name)
        # OBJ com .mtl ao lado: manda junto (nomes dos materiais)
        mtl = os.path.splitext(mpath)[0] + ".mtl"
        if os.path.isfile(mtl):
            shutil.copy2(mtl, os.path.join(out, os.path.basename(mtl)))
    try:
        project = sp_project.name() or ""
    except Exception:
        project = ""

    prev = STATE.folder
    STATE.publish(out, files, mesh, project)
    _log(STATE.status)
    # apaga exportações antigas (mantém a anterior por segurança enquanto o navegador baixa)
    try:
        for d in os.listdir(EXPORT_ROOT):
            full = os.path.join(EXPORT_ROOT, d)
            if full not in (out, prev) and os.path.isdir(full):
                shutil.rmtree(full, ignore_errors=True)
    except Exception:
        pass


if IN_PAINTER:
    class LinkPanel(QtWidgets.QWidget):
        def __init__(self):
            super().__init__()
            self.setObjectName("TexBakedLink")
            self.setWindowTitle("TexBaked Link")
            self.cfg = load_settings()
            STATE.output_dir = self.cfg.get("output_dir", "")
            STATE.app_url = self.cfg.get("app_url", APP_URL)

            lay = QtWidgets.QVBoxLayout(self)
            title = QtWidgets.QLabel("<b style='font-size:15px'>TEX<span style='color:#e1252b'>BAKED</span> Link</b>"
                                     "<br><span style='color:#999'>Painter → bake com luz para o AssaultCube</span>")
            lay.addWidget(title)

            self.status = QtWidgets.QLabel()
            self.status.setWordWrap(True)
            lay.addWidget(self.status)

            row = QtWidgets.QHBoxLayout()
            self.btn_send = QtWidgets.QPushButton("Enviar agora")
            self.btn_send.setStyleSheet("QPushButton{background:#e1252b;color:white;font-weight:bold;padding:6px}")
            self.btn_send.clicked.connect(self.send_now)
            self.btn_open = QtWidgets.QPushButton("Abrir o TexBaked")
            self.btn_open.clicked.connect(lambda: webbrowser.open(app_link_url()))
            row.addWidget(self.btn_send)
            row.addWidget(self.btn_open)
            lay.addLayout(row)

            self.chk_save = QtWidgets.QCheckBox("Enviar ao salvar o projeto (Ctrl+S)")
            self.chk_save.setChecked(self.cfg.get("on_save", True))
            self.chk_save.toggled.connect(self._store)
            lay.addWidget(self.chk_save)

            self.live_event = getattr(sp_event, "LayerStacksModelDataChanged", None)
            self.chk_live = QtWidgets.QCheckBox("Ao vivo: enviar a cada mudança nas camadas")
            self.chk_live.setChecked(self.cfg.get("live", False) and self.live_event is not None)
            self.chk_live.setEnabled(self.live_event is not None)
            if self.live_event is None:
                self.chk_live.setToolTip("Esta versão do Painter não avisa mudanças nas camadas; use Ctrl+S.")
            self.chk_live.toggled.connect(self._store)
            lay.addWidget(self.chk_live)

            lay.addWidget(QtWidgets.QLabel("Pasta onde salvar o bake que volta do TexBaked:"))
            orow = QtWidgets.QHBoxLayout()
            self.out_edit = QtWidgets.QLineEdit(STATE.output_dir)
            self.out_edit.setPlaceholderText("ex.: C:/AssaultCube/packages/models/meu_modelo")
            self.out_edit.editingFinished.connect(self._store)
            btn = QtWidgets.QPushButton("…")
            btn.setFixedWidth(28)
            btn.clicked.connect(self.pick_dir)
            orow.addWidget(self.out_edit)
            orow.addWidget(btn)
            lay.addLayout(orow)

            lay.addWidget(QtWidgets.QLabel("Endereço do TexBaked:"))
            self.url_edit = QtWidgets.QLineEdit(STATE.app_url)
            self.url_edit.editingFinished.connect(self._store)
            lay.addWidget(self.url_edit)
            lay.addStretch(1)

            self.debounce = QtCore.QTimer(self)
            self.debounce.setSingleShot(True)
            self.debounce.setInterval(2500)
            self.debounce.timeout.connect(self.send_now)
            self.ticker = QtCore.QTimer(self)
            self.ticker.setInterval(1000)
            self.ticker.timeout.connect(self.refresh)
            self.ticker.start()
            self.refresh()

        def _store(self, *_):
            STATE.output_dir = self.out_edit.text().strip()
            url = self.url_edit.text().strip() or APP_URL
            if not url.endswith("/") and "?" not in url:
                url += "/"
            STATE.app_url = url
            self.cfg.update(output_dir=STATE.output_dir, app_url=url,
                            on_save=self.chk_save.isChecked(), live=self.chk_live.isChecked())
            save_settings(self.cfg)

        def pick_dir(self):
            d = QtWidgets.QFileDialog.getExistingDirectory(self, "Pasta para salvar o bake", self.out_edit.text())
            if d:
                self.out_edit.setText(d)
                self._store()

        def refresh(self):
            port = SERVER["port"]
            self.status.setText("Servidor: <b>127.0.0.1:{}</b><br>{}".format(port, STATE.status) if port
                                else "<span style='color:#e1252b'>Servidor desligado</span>")

        def send_now(self):
            try:
                export_from_painter()
            except Exception as e:
                STATE.status = "Erro: {}".format(e)
                _log(STATE.status)
            self.refresh()

        def on_saved(self, *_):
            if self.chk_save.isChecked():
                self.send_now()

        def on_changed(self, *_):
            if self.chk_live.isChecked():
                self.debounce.start()

    PLUGIN = {"widget": None, "dock": None, "events": []}

    def start_plugin():
        try:
            port = start_server()
            _log("Servidor em 127.0.0.1:{}".format(port))
        except Exception as e:
            _log(str(e))
        w = LinkPanel()
        PLUGIN["widget"] = w
        PLUGIN["dock"] = sp_ui.add_dock_widget(w)
        for ev, cb in ((sp_event.ProjectSaved, w.on_saved),
                       (w.live_event, w.on_changed)):
            if ev is not None:
                sp_event.DISPATCHER.connect(ev, cb)
                PLUGIN["events"].append((ev, cb))

    def close_plugin():
        for ev, cb in PLUGIN["events"]:
            try:
                sp_event.DISPATCHER.disconnect(ev, cb)
            except Exception:
                pass
        PLUGIN["events"].clear()
        if PLUGIN["widget"]:
            try:
                sp_ui.delete_ui_element(PLUGIN["widget"])
            except Exception:
                pass
        PLUGIN["widget"] = None
        stop_server()


# ---------------------------------------------------------------------------
# Teste fora do Painter: serve uma pasta como se fosse uma exportação
# ---------------------------------------------------------------------------
if __name__ == "__main__" and not IN_PAINTER:
    folder = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else ".")
    out_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(folder, "baked")
    STATE.output_dir = out_dir
    names = sorted(f for f in os.listdir(folder) if os.path.isfile(os.path.join(folder, f)))
    meshes = [n for n in names if n.lower().endswith((".obj", ".fbx", ".glb"))]
    mesh = None
    if meshes:
        st = os.stat(os.path.join(folder, meshes[0]))
        mesh = {"name": meshes[0], "size": st.st_size, "mtime": int(st.st_mtime)}
    files = [n for n in names if n.lower().endswith((".png", ".jpg", ".jpeg", ".tga"))] + ([meshes[0]] if mesh else [])
    port = start_server()
    STATE.publish(folder, files, mesh, os.path.basename(folder))
    print("TexBaked Link (teste) em http://127.0.0.1:{}/manifest  ->  {}".format(port, app_link_url()))
    print("Bakes recebidos vão para:", out_dir)
    print("Digite 'r' + Enter para simular um novo envio; Ctrl+C para sair.")
    try:
        while True:
            line = sys.stdin.readline()
            if not line:
                time.sleep(3600)
            if line.strip() == "r":
                STATE.publish(folder, files, mesh, os.path.basename(folder))
                print("versão", STATE.version)
    except KeyboardInterrupt:
        stop_server()
