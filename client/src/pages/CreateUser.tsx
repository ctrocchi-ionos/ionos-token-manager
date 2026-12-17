// Placeholder: replaced by the create-user wizard.
import { Link } from 'react-router-dom';

export default function CreateUser() {
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold text-gray-900">Create user</h1>
      <p className="text-sm text-gray-500">The create-user form is not available in this version of the page yet.</p>
      <Link to="/users" className="text-sm text-blue-600 hover:underline">Back to users</Link>
    </div>
  );
}
