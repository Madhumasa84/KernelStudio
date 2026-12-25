# JupyterHub configuration for the browser suites (scripts/e2e-run.sh with
# E2E_HOST=hub): one local user, "demo", whose server is JupyterLab on the
# fixture workspace. Everything listens on 127.0.0.1 and nothing is kept
# outside the fixture folder.
import os
import sys

fixture = os.environ["E2E_HUB_DIR"]
port = int(os.environ["E2E_HUB_PORT"])

c = get_config()  # noqa: F821
c.JupyterHub.bind_url = f"http://127.0.0.1:{port}"
c.JupyterHub.hub_bind_url = f"http://127.0.0.1:{port + 1}"
c.ConfigurableHTTPProxy.api_url = f"http://127.0.0.1:{port + 2}"
c.ConfigurableHTTPProxy.command = [os.environ["E2E_HUB_PROXY"]]
c.JupyterHub.db_url = f"sqlite:///{fixture}/hub/jupyterhub.sqlite"
c.JupyterHub.cookie_secret_file = f"{fixture}/hub/cookie_secret"

# "demo" signs in with the fixture's token as password.
c.JupyterHub.authenticator_class = "dummy"
c.DummyAuthenticator.password = os.environ["E2E_HUB_TOKEN"]
c.Authenticator.allowed_users = {"demo"}

c.JupyterHub.spawner_class = "simple"
c.Spawner.cmd = [sys.executable, "-m", "jupyterhub.singleuser"]
c.Spawner.default_url = "/lab"
# As in scripts/e2e-run.sh: JupyterLab starts no language server of its own.
c.Spawner.args = ["--LanguageServerManager.autodetect=False"]
c.Spawner.notebook_dir = f"{fixture}/ws"
c.SimpleLocalProcessSpawner.home_dir_template = f"{fixture}/home"
c.Spawner.environment = {
    "CLAUDE_CONFIG_DIR": f"{fixture}/agents/claude",
    "CODEX_HOME": f"{fixture}/agents/codex",
    "JUPYTER_CONFIG_DIR": f"{fixture}/jupyter/config",
    "JUPYTER_DATA_DIR": f"{fixture}/jupyter/data",
    "JUPYTER_RUNTIME_DIR": f"{fixture}/jupyter/runtime",
}

# The runner and the suites use the fixture's token: to start and stop the
# user's server, and for that server's REST API.
c.JupyterHub.services = [{"name": "e2e", "api_token": os.environ["E2E_HUB_TOKEN"]}]
c.JupyterHub.load_roles = [{
    "name": "e2e",
    "services": ["e2e"],
    "scopes": ["servers!user=demo", "access:servers!user=demo", "read:users!user=demo"],
}]
