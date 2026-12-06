"""SNMP diagnostics without credential values or remote error text."""

import traceback
from utils.logger import snmp_logger


def failure(operation, error, **context):
    # Exception messages from agents/libraries may contain credentials.
    # Keep the traceback frames and exception type for server-side diagnosis.
    snmp_logger.error(
        "%s failed %s exception=%s\n%s",
        operation,
        " ".join(f"{key}={value}" for key, value in context.items()),
        type(error).__name__,
        "".join(traceback.format_tb(error.__traceback__)),
    )
