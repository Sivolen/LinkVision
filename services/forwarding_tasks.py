"""Short-lived bounded analysis tasks for the single application process."""
from concurrent.futures import ThreadPoolExecutor
from secrets import token_urlsafe
from time import monotonic

from flask import abort, current_app
from flask_login import current_user
from models import db
from extensions import socketio
from services.forwarding import Forwarding
from services.notifications import _native_threading

_guard=_native_threading.Lock()
_tasks={}
_pool=ThreadPoolExecutor(max_workers=4,thread_name_prefix="l3")


def _compute(app,map_id,params,stop,user,token):
    with app.app_context():
        try:
            result=Forwarding(map_id,params,stop.is_set).analyze()
            if stop.is_set():
                return dict(state="cancelled")
            return dict(state="done",result=result)
        except (KeyError,ValueError,TypeError,OverflowError):
            return dict(state="invalid")
        except Exception:
            return dict(state="failed")
        finally:
            db.session.remove()
            try:
                socketio.emit("network_analysis",{"id":token,"map":map_id},room=f"user_{user}")
            except Exception:
                app.logger.warning("Network analysis completion event unavailable")


def task(map_id,params):
    user=int(current_user.id)
    owner=(user,map_id)
    now=monotonic()
    with _guard:
        for key,(_,deadline,stop,future) in list(_tasks.items()):
            if deadline<=now:
                stop.set()
                future.cancel()
                del _tasks[key]
        if params["op"]=="start":
            active=[key for key,(who,_,stop,f) in _tasks.items() if who==owner and not f.done()]
            if active or len(_tasks)>=32:
                return dict(state="busy"),429
            token=token_urlsafe(24)
            stop=_native_threading.Event()
            app=current_app._get_current_object()
            future=_pool.submit(_compute,app,map_id,params,stop,user,token)
            _tasks[token]=(owner,now+30,stop,future)
            return dict(job=token,state="running"),202
        token=params["job"]
        item=_tasks.get(token)
        if not item or item[0]!=owner:
            abort(404)
        _,_,stop,future=item
        if params["op"]=="stop":
            stop.set()
            future.cancel()
            del _tasks[token]
            return dict(state="cancelled"),200
        if not future.done():
            return dict(state="running"),202
        del _tasks[token]
        return future.result(),200
