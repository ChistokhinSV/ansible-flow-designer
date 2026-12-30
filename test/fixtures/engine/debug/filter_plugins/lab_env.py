# A filter of the project's own that reads the environment (AFD-571).
import os


class FilterModule:
    def filters(self):
        return {"lab_env": lambda name: os.environ.get(name, "unset")}
