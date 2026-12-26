"""Проверки удаления папок вместе с их разрешениями."""

from extensions import db
from models import FolderPermission, MapFolder
from services.folder_service import create_folder, delete_folder


def test_delete_folder_removes_folder_permissions(app):
    with app.app_context():
        folder = create_folder("Permission folder", owner_id=1)
        perm = FolderPermission(folder_id=folder.id, user_id=2, role="viewer")
        db.session.add(perm)
        db.session.commit()
        folder_id, perm_id = folder.id, perm.id

        delete_folder(folder_id)

        assert db.session.get(MapFolder, folder_id) is None
        assert db.session.get(FolderPermission, perm_id) is None


def test_sidebar_shows_only_shared_maps_and_granted_branches(app):
    from models import User, Map
    from services.map_service import sidebar_cache, get_sidebar_tree_data

    with app.app_context():
        user = User.query.filter_by(username="testuser").one()
        owner = User.query.filter_by(username="admin").one()
        root = create_folder("Root", owner_id=owner.id)
        shared = create_folder("Shared", owner_id=owner.id, parent_id=root.id)
        child = create_folder("Child", owner_id=owner.id, parent_id=shared.id)
        create_folder("Hidden", owner_id=owner.id, parent_id=root.id)
        db.session.add(FolderPermission(folder_id=shared.id, user_id=user.id, role="viewer"))
        Map.query.filter_by(name="Shared Viewer Map").one().folder_id = root.id
        db.session.add(Map(name="Hidden map", owner_id=owner.id, folder_id=root.id))
        db.session.add(Map(name="Inherited", owner_id=owner.id, folder_id=child.id))
        db.session.commit()

        sidebar_cache.clear()
        tree = get_sidebar_tree_data(user)
        branch = next(item for item in tree["children"] if item["name"] == "Root")
        assert {item["name"] for item in branch["children"]} == {"Shared", "Shared Viewer Map"}
        shared_node = next(item for item in branch["children"] if item["name"] == "Shared")
        assert shared_node["children"][0]["children"][0]["name"] == "Inherited"
        sidebar_cache.clear()
