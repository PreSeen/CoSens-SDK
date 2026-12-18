from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as _package_version


def _user_agent():
    try:
        release = _package_version("cosens-sdk")
    except PackageNotFoundError:
        release = "source"
    return f"cosens-sdk-python/{release}"


USER_AGENT = _user_agent()
